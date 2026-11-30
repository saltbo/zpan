package stream

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/anacrolix/torrent"
	"github.com/anacrolix/torrent/metainfo"
	"golang.org/x/time/rate"

	"github.com/saltbo/zpan/internal/downloader"
	"github.com/saltbo/zpan/pkg/downloaders/core"
)

type regionResolver struct{}

func (regionResolver) LookupPeerRegion(ip string) (string, string) {
	if ip == "127.0.0.1" {
		return "US", "CA"
	}
	return "", ""
}

// [spec: torrents/stream-engine-reports-swarm]
func TestEngineReportsFilesAndSeeding(t *testing.T) {
	sw := newSwarm(t)
	engine := startEngine(t, false)
	task := listOnlyTask(sw.url)

	var last downloader.ProgressUpdate
	if _, err := downloadReporting(t, engine, sw, task, func(update downloader.ProgressUpdate) { last = update }); err != nil {
		t.Fatal(err)
	}
	runtime := last.Runtime
	if runtime == nil || runtime.Engine != "stream" || runtime.Phase != "downloading" {
		t.Fatalf("runtime = %+v", runtime)
	}
	if runtime.Torrent == nil || runtime.Torrent.InfoHash != sw.infoHash || runtime.Torrent.Leechers == nil || runtime.Torrent.Peers == nil {
		t.Fatalf("torrent = %+v", runtime.Torrent)
	}
	if runtime.Seeding == nil || runtime.Seeding.UploadedBytes == nil || runtime.Seeding.UploadBytesPerSecond == nil {
		t.Fatalf("seeding = %+v", runtime.Seeding)
	}
	// Every file of the torrent, by its path inside it, complete.
	if len(runtime.Files) != len(sw.files) {
		t.Fatalf("files = %+v", runtime.Files)
	}
	for _, file := range runtime.Files {
		data, ok := sw.files[file.Path]
		if !ok || file.Size != int64(len(data)) || file.CompletedBytes == nil || *file.CompletedBytes != file.Size || file.Selected == nil || !*file.Selected {
			t.Fatalf("file = %+v", file)
		}
	}
	if runtime.ETASeconds != nil {
		t.Fatalf("a finished torrent has no ETA, got %d", *runtime.ETASeconds)
	}
}

// [spec: torrents/stream-engine-reports-swarm]
func TestEngineReportsConnectedPeers(t *testing.T) {
	sw := newSwarm(t)
	cfg := downloader.Config{DownloadDir: t.TempDir(), StateDir: t.TempDir(), StreamEnabled: true, GeoIP: regionResolver{}}
	created, err := New(cfg)
	if err != nil {
		t.Fatal(err)
	}
	engine := created.(*Engine)
	engine.configure = func(c *torrent.ClientConfig) {
		offline(c)
		// One chunk at once and then a trickle, so the download, and the
		// connection to the seeder, lasts while the test looks.
		c.DownloadRateLimiter = rate.NewLimiter(1024, 16<<10)
	}
	if err := engine.Start(context.Background()); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = engine.Stop(context.Background()) })
	held, err := engine.add(context.Background(), listOnlyTask(sw.url))
	if err != nil {
		t.Fatal(err)
	}
	held.torrent.DownloadAll()
	held.torrent.AddClientPeer(sw.seeder)

	// The seeder is a connected peer holding every piece, located by GeoIP.
	deadline := time.Now().Add(10 * time.Second)
	for {
		runtime := engine.runtime(held.torrent, rates{})
		if len(runtime.Peers) > 0 && runtime.Peers[0].Progress != nil && *runtime.Peers[0].Progress == 1 {
			peer := runtime.Peers[0]
			if !strings.HasPrefix(peer.Address, "127.0.0.1:") || peer.DownloadBps == nil || peer.UploadBps == nil ||
				peer.CountryCode != "US" || peer.RegionCode != "CA" {
				t.Fatalf("peer = %+v", peer)
			}
			if *runtime.Connections != 1 || *runtime.Torrent.Seeders != 1 || *runtime.Torrent.Leechers != 0 || *runtime.Torrent.Peers < 1 {
				t.Fatalf("connections %d, seeders %d, leechers %d, peers %d",
					*runtime.Connections, *runtime.Torrent.Seeders, *runtime.Torrent.Leechers, *runtime.Torrent.Peers)
			}
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("the seeder was not reported: %+v", runtime.Peers)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

// [spec: torrents/stream-engine-reports-swarm]
func TestEngineReportsETAFromTheDownloadRate(t *testing.T) {
	sw := newSwarm(t)
	engine := startEngine(t, false)
	held, err := engine.add(context.Background(), listOnlyTask(sw.url))
	if err != nil {
		t.Fatal(err)
	}
	missing := held.torrent.BytesMissing()
	runtime := engine.runtime(held.torrent, rates{download: 1000, upload: 7})
	if runtime.ETASeconds == nil || *runtime.ETASeconds != missing/1000 {
		t.Fatalf("eta = %v, want %d", runtime.ETASeconds, missing/1000)
	}
	if *runtime.Seeding.UploadBytesPerSecond != 7 || runtime.Progress.Download.Bps != 1000 {
		t.Fatalf("rates = %+v %+v", runtime.Seeding, runtime.Progress)
	}
	if runtime := engine.runtime(held.torrent, rates{}); runtime.ETASeconds != nil {
		t.Fatalf("an idle torrent has no ETA, got %d", *runtime.ETASeconds)
	}
	snapshot, ok, err := engine.InspectTask(context.Background(), listOnlyTask(sw.url))
	if err != nil || !ok || snapshot.Runtime == nil || len(snapshot.Runtime.Files) != len(sw.files) {
		t.Fatalf("snapshot = %+v, %v, %v", snapshot, ok, err)
	}
}

// [spec: download-tasks/fixed-tracker-list]
func TestEngineAddsTheConfiguredTrackersToEveryTorrent(t *testing.T) {
	sw := newSwarm(t)
	cfg := downloader.Config{
		DownloadDir:   t.TempDir(),
		StateDir:      t.TempDir(),
		StreamEnabled: true,
		// Unreachable local trackers keep the test off the network.
		BTTrackers:       "udp://127.0.0.1:9/announce\nhttp://127.0.0.1:9/announce,udp://127.0.0.1:9/announce",
		BTTrackerListURL: "http://127.0.0.1:9/unused",
	}
	created, err := New(cfg)
	if err != nil {
		t.Fatal(err)
	}
	engine := created.(*Engine)
	engine.configure = func(c *torrent.ClientConfig) {
		offline(c)
		c.DisableTrackers = false
	}
	if err := engine.Start(context.Background()); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = engine.Stop(context.Background()) })

	held, err := engine.add(context.Background(), listOnlyTask(sw.url))
	if err != nil {
		t.Fatal(err)
	}
	var urls []string
	for _, tracker := range engine.runtime(held.torrent, rates{}).Trackers {
		urls = append(urls, tracker.URL)
	}
	want := []string{"udp://127.0.0.1:9/announce", "http://127.0.0.1:9/announce"}
	if !slices.Equal(urls, want) {
		t.Fatalf("trackers = %q, want %q", urls, want)
	}
}

func TestEngineWithoutTrackersAddsNone(t *testing.T) {
	sw := newSwarm(t)
	engine := startEngine(t, false)
	held, err := engine.add(context.Background(), listOnlyTask(sw.url))
	if err != nil {
		t.Fatal(err)
	}
	if got := engine.runtime(held.torrent, rates{}).Trackers; len(got) != 0 {
		t.Fatalf("trackers = %+v", got)
	}
}

func TestRateMeterAveragesOverTheSampleInterval(t *testing.T) {
	start := time.Unix(100, 0)
	meter := &rateMeter{at: start, downloaded: 1000, uploaded: 50}
	if got := meter.advance(start.Add(2*time.Second), 5000, 250); got != (rates{download: 2000, upload: 100}) {
		t.Fatalf("rates = %+v", got)
	}
	// Counters that go back, as after a piece fails its check, read as idle.
	if got := meter.advance(start.Add(3*time.Second), 4000, 250); got != (rates{}) {
		t.Fatalf("rates = %+v", got)
	}
	if got := meter.advance(start.Add(3*time.Second), 9000, 900); got != (rates{}) {
		t.Fatalf("rates with no time passed = %+v", got)
	}
}

// [spec: torrents/stream-engine-reports-swarm]
func TestEngineReportsAMagnetBeforeItsMetadataArrives(t *testing.T) {
	sw := newSwarm(t)
	engine := startEngine(t, false)
	task := downloader.DownloadTask{
		ID:          "task-magnet",
		Source:      downloader.Source{Type: "magnet", URI: "magnet:?xt=urn:btih:" + sw.infoHash},
		Destination: downloader.Destination{ListOnly: true},
	}
	held, err := engine.add(context.Background(), task)
	if err != nil {
		t.Fatal(err)
	}
	runtime := engine.runtime(held.torrent, rates{download: 100})
	if runtime.Phase != "metadata" || runtime.Files != nil || runtime.ETASeconds != nil || runtime.Torrent.InfoHash != sw.infoHash {
		t.Fatalf("runtime = %+v", runtime)
	}
}

// startTrackingEngine is an engine that announces to the trackers listed in
// btTrackers, keeping its tasks under downloadDir.
func startTrackingEngine(t *testing.T, downloadDir string, btTrackers string) *Engine {
	t.Helper()
	created, err := New(downloader.Config{DownloadDir: downloadDir, StateDir: t.TempDir(), StreamEnabled: true, BTTrackers: btTrackers})
	if err != nil {
		t.Fatal(err)
	}
	engine := created.(*Engine)
	engine.configure = func(c *torrent.ClientConfig) {
		offline(c)
		c.DisableTrackers = false
	}
	if err := engine.Start(context.Background()); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = engine.Stop(context.Background()) })
	return engine
}

func announceURLs(t *testing.T, data []byte) []string {
	t.Helper()
	mi, err := metainfo.Load(bytes.NewReader(data))
	if err != nil {
		t.Fatal(err)
	}
	return slices.Concat(mi.UpvertedAnnounceList()...)
}

// [spec: download-tasks/resumed-task-takes-current-trackers]
func TestEngineResumesATaskWithTheCurrentTrackerList(t *testing.T) {
	// Unreachable local trackers keep the test off the network.
	const own, old, current = "udp://127.0.0.1:9/own", "udp://127.0.0.1:9/old", "udp://127.0.0.1:9/current"
	sw := newSwarmAnnouncing(t, "episode", metainfo.AnnounceList{{own}})
	downloadDir := t.TempDir()
	task := listOnlyTask(sw.url)

	first := startTrackingEngine(t, downloadDir, old)
	if _, err := download(t, first, sw, task, nil); err != nil {
		t.Fatal(err)
	}
	// The kept and the reported .torrent list only the torrent's own trackers.
	saved, err := os.ReadFile(filepath.Join(downloadDir, task.ID, core.MetadataFileName))
	if err != nil {
		t.Fatal(err)
	}
	if got := announceURLs(t, saved); !slices.Equal(got, []string{own}) {
		t.Fatalf("saved .torrent trackers = %q, want only %q", got, own)
	}
	reported, err := first.TorrentMetadata(context.Background(), task)
	if err != nil {
		t.Fatal(err)
	}
	if got := announceURLs(t, reported); !slices.Equal(got, []string{own}) {
		t.Fatalf("reported .torrent trackers = %q, want only %q", got, own)
	}
	if err := first.Stop(context.Background()); err != nil {
		t.Fatal(err)
	}

	// Restarted with another tracker list, the resumed task announces to its
	// own trackers and that list, not the one it was first added with.
	resumed := startTrackingEngine(t, downloadDir, current)
	held, err := resumed.add(context.Background(), task)
	if err != nil {
		t.Fatal(err)
	}
	var urls []string
	for _, tracker := range resumed.runtime(held.torrent, rates{}).Trackers {
		urls = append(urls, tracker.URL)
	}
	if want := []string{own, current}; !slices.Equal(urls, want) {
		t.Fatalf("resumed trackers = %q, want %q", urls, want)
	}
	reported, err = resumed.TorrentMetadata(context.Background(), task)
	if err != nil {
		t.Fatal(err)
	}
	if got := announceURLs(t, reported); !slices.Equal(got, []string{own}) {
		t.Fatalf("reported .torrent trackers after resume = %q, want only %q", got, own)
	}
}
