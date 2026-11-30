package stream

import (
	"bytes"
	"context"
	"crypto/sha1"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/anacrolix/torrent"
	"github.com/anacrolix/torrent/bencode"
	"github.com/anacrolix/torrent/metainfo"
	"github.com/anacrolix/torrent/storage"

	"github.com/saltbo/zpan/internal/downloader"
)

const testPieceLength = 16 << 10

// swarm is a local seeder of a two-file torrent and an HTTP server that
// serves its .torrent file, as a torrent URL would.
type swarm struct {
	seeder   *torrent.Client
	torrent  []byte
	url      string
	files    map[string][]byte
	infoHash string
}

func offline(cfg *torrent.ClientConfig) {
	cfg.NoDHT = true
	cfg.DisableTrackers = true
	cfg.DisablePEX = true
	cfg.DisableIPv6 = true
	cfg.ListenHost = func(string) string { return "127.0.0.1" }
	cfg.ListenPort = 0
}

func newSwarm(t *testing.T) swarm {
	return newSwarmOf(t, "episode")
}

func newSwarmOf(t *testing.T, label string) swarm {
	t.Helper()
	return newSwarmAnnouncing(t, label, nil)
}

// newSwarmAnnouncing is a swarm whose .torrent file lists announceList as its
// own trackers.
func newSwarmAnnouncing(t *testing.T, label string, announceList metainfo.AnnounceList) swarm {
	t.Helper()
	seedDir := t.TempDir()
	root := filepath.Join(seedDir, "Show")
	files := map[string][]byte{
		"E01.mkv": bytes.Repeat([]byte("first "+label+" "), 9000),
		"E02.mkv": bytes.Repeat([]byte("second "+label+" "), 7000),
	}
	if err := os.MkdirAll(root, 0o755); err != nil {
		t.Fatal(err)
	}
	for name, data := range files {
		if err := os.WriteFile(filepath.Join(root, name), data, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	info := metainfo.Info{PieceLength: testPieceLength}
	if err := info.BuildFromFilePath(root); err != nil {
		t.Fatal(err)
	}
	infoBytes, err := bencode.Marshal(info)
	if err != nil {
		t.Fatal(err)
	}
	mi := metainfo.MetaInfo{InfoBytes: infoBytes, AnnounceList: announceList}
	var buf bytes.Buffer
	if err := mi.Write(&buf); err != nil {
		t.Fatal(err)
	}

	cfg := torrent.NewDefaultClientConfig()
	offline(cfg)
	cfg.Seed = true
	cfg.DataDir = seedDir
	seeder, err := torrent.NewClient(cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { seeder.Close() })
	spec, err := torrent.TorrentSpecFromMetaInfoErr(&mi)
	if err != nil {
		t.Fatal(err)
	}
	spec.Storage = storage.NewFile(seedDir)
	seeded, _, err := seeder.AddTorrentSpec(spec)
	if err != nil {
		t.Fatal(err)
	}
	if err := seeded.VerifyData(); err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write(buf.Bytes())
	}))
	t.Cleanup(server.Close)
	return swarm{seeder: seeder, torrent: buf.Bytes(), url: server.URL + "/show.torrent", files: files, infoHash: mi.HashInfoBytes().HexString()}
}

type fakeAdopter struct {
	task     downloader.DownloadTask
	metadata []byte
	err      error
}

func (f *fakeAdopter) AdoptTorrent(_ context.Context, task downloader.DownloadTask, metadata []byte) (*downloader.Seed, error) {
	f.task = task
	f.metadata = metadata
	if f.err != nil {
		return nil, f.err
	}
	return &downloader.Seed{Engine: "qbittorrent", ID: "adopted"}, nil
}

func startEngine(t *testing.T, seed bool) *Engine {
	t.Helper()
	cfg := downloader.Config{DownloadDir: t.TempDir(), StateDir: t.TempDir(), SeedEnabled: seed, StreamEnabled: true}
	created, err := New(cfg)
	if err != nil {
		t.Fatal(err)
	}
	engine := created.(*Engine)
	engine.configure = offline
	if err := engine.Start(context.Background()); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = engine.Stop(context.Background()) })
	return engine
}

// download runs the task and connects the engine's torrent to the seeder.
func download(t *testing.T, engine *Engine, sw swarm, task downloader.DownloadTask, onProgress func()) (downloader.Result, error) {
	t.Helper()
	return downloadReporting(t, engine, sw, task, func(downloader.ProgressUpdate) {
		if onProgress != nil {
			onProgress()
		}
	})
}

// downloadReporting runs the task like download, handing each progress update
// to report.
func downloadReporting(t *testing.T, engine *Engine, sw swarm, task downloader.DownloadTask, report func(downloader.ProgressUpdate)) (downloader.Result, error) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	go func() {
		for ctx.Err() == nil {
			engine.mu.Lock()
			held := engine.tasks[task.ID]
			engine.mu.Unlock()
			if held != nil {
				held.torrent.AddClientPeer(sw.seeder)
				return
			}
			time.Sleep(20 * time.Millisecond)
		}
	}()
	return engine.Download(ctx, task, func(update downloader.ProgressUpdate) error {
		report(update)
		return nil
	})
}

func listOnlyTask(url string) downloader.DownloadTask {
	return listOnlyTaskWithID("task-1", url)
}

func listOnlyTaskWithID(id string, url string) downloader.DownloadTask {
	return downloader.DownloadTask{
		ID:          id,
		Source:      downloader.Source{Type: "torrent_url", URI: url},
		Destination: downloader.Destination{ListOnly: true},
	}
}

// [spec: torrents/stream-engine-hands-over-to-qbittorrent]
func TestEngineDownloadsInQBittorrentLayoutAndHandsTheTorrentOver(t *testing.T) {
	sw := newSwarm(t)
	engine := startEngine(t, true)
	adopter := &fakeAdopter{}
	engine.SetAdopter(adopter)
	task := listOnlyTask(sw.url)

	result, err := download(t, engine, sw, task, nil)
	if err != nil {
		t.Fatal(err)
	}
	// The files sit under the task folder in the torrent's own tree, as
	// qBittorrent's Original layout puts them.
	dir := filepath.Join(engine.cfg.DownloadDir, task.ID)
	for name, want := range sw.files {
		got, err := os.ReadFile(filepath.Join(dir, "Show", name))
		if err != nil || !bytes.Equal(got, want) {
			t.Fatalf("%s: %v, %d bytes", name, err, len(got))
		}
	}
	if !result.IsDir || result.Path != filepath.Join(dir, "Show") {
		t.Fatalf("result = %+v", result)
	}
	// The finished torrent goes to the adopter with its .torrent file.
	if result.Seed == nil || result.Seed.ID != "adopted" || adopter.task.ID != task.ID {
		t.Fatalf("seed = %+v, adopter task %q", result.Seed, adopter.task.ID)
	}
	mi, err := metainfo.Load(bytes.NewReader(adopter.metadata))
	if err != nil || mi.HashInfoBytes().HexString() != sw.infoHash {
		t.Fatalf("adopted metadata: %v", err)
	}
	if _, held := engine.tasks[task.ID]; held {
		t.Fatal("the engine still holds the handed-over torrent")
	}
	// The metadata stays beside the files for the report and a resumed run.
	if data, err := engine.TorrentMetadata(context.Background(), task); err != nil || len(data) == 0 {
		t.Fatalf("metadata after hand-over: %v", err)
	}

	if err := engine.ResetTask(context.Background(), task); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(dir); !os.IsNotExist(err) {
		t.Fatalf("task folder left after reset: %v", err)
	}

	// Letting torrents go leaves the engine able to run the next one.
	next := newSwarmOf(t, "special")
	if _, err := download(t, engine, next, listOnlyTaskWithID("task-2", next.url), nil); err != nil {
		t.Fatalf("a torrent after the first was let go: %v", err)
	}
}

// [spec: torrents/stream-engine-hands-over-to-aria2]
func TestEngineKeepsTheFilesWhenNoEngineTakesTheTorrentOver(t *testing.T) {
	for name, adopter := range map[string]*fakeAdopter{
		"no external engine": nil,
		"a failed hand-off":  {err: errors.New("add torrent to aria2: refused")},
	} {
		t.Run(name, func(t *testing.T) {
			sw := newSwarm(t)
			engine := startEngine(t, true)
			if adopter != nil {
				engine.SetAdopter(adopter)
			}
			task := listOnlyTask(sw.url)

			result, err := download(t, engine, sw, task, nil)
			if err != nil {
				t.Fatal(err)
			}
			if result.Seed != nil {
				t.Fatalf("seed = %+v", result.Seed)
			}
			if _, held := engine.tasks[task.ID]; held {
				t.Fatal("the engine became the seeder")
			}
			dir := filepath.Join(engine.cfg.DownloadDir, task.ID)
			for name, want := range sw.files {
				got, err := os.ReadFile(filepath.Join(dir, "Show", name))
				if err != nil || !bytes.Equal(got, want) {
					t.Fatalf("%s: %v, %d bytes", name, err, len(got))
				}
			}
		})
	}
}

// [spec: torrents/stream-engine-follows-the-player]
func TestEngineServesVerifiedPiecesWhileDownloadingAndFromDiskAfter(t *testing.T) {
	sw := newSwarm(t)
	engine := startEngine(t, false)
	task := listOnlyTask(sw.url)
	var source downloader.TorrentPieceSource
	result, err := download(t, engine, sw, task, func() {
		if source == nil {
			if found, ok := engine.PieceSource(task); ok {
				source = found
				source.Want([]int{3}, 2*testPieceLength)
			}
		}
	})
	if err != nil {
		t.Fatal(err)
	}
	if result.Seed != nil {
		t.Fatalf("seed without seeding: %+v", result.Seed)
	}
	if source == nil {
		t.Fatal("no piece source while downloading")
	}
	mi, err := metainfo.Load(bytes.NewReader(sw.torrent))
	if err != nil {
		t.Fatal(err)
	}
	info, err := mi.UnmarshalInfo()
	if err != nil {
		t.Fatal(err)
	}
	// Released by the engine, the source reads the complete files on disk.
	for _, piece := range []int{0, 3, info.NumPieces() - 1} {
		data, ok := source.ReadPiece(context.Background(), piece)
		sum := sha1.Sum(data)
		if !ok || !bytes.Equal(sum[:], info.Piece(piece).V1Hash().Unwrap().Bytes()) {
			t.Fatalf("piece %d: ok=%v", piece, ok)
		}
	}
	if _, ok := source.ReadPiece(context.Background(), info.NumPieces()); ok {
		t.Fatal("read a piece past the end")
	}
}

func TestEngineRunsOnlyTorrentSources(t *testing.T) {
	engine := &Engine{}
	if got := engine.Capabilities().SourceTypes; len(got) != 3 || got[0] != "magnet" {
		t.Fatalf("source types = %v", got)
	}
	if err := engine.Check(context.Background()); err == nil {
		t.Fatal("an engine that was not started passed its check")
	}
}

func TestPieceSourceGivesTheNewestWantTheHighestPriority(t *testing.T) {
	sw := newSwarm(t)
	engine := startEngine(t, false)
	task := listOnlyTask(sw.url)
	held, err := engine.add(context.Background(), task)
	if err != nil {
		t.Fatal(err)
	}
	// The source is there before the metadata is.
	if _, ok := engine.PieceSource(task); !ok {
		t.Fatal("no piece source before the metadata")
	}
	<-held.torrent.GotInfo()
	source, ok := engine.PieceSource(task)
	if !ok {
		t.Fatal("no piece source")
	}
	priority := func(piece int) torrent.PiecePriority { return held.torrent.PieceState(piece).Priority }
	// Priorities show once the engine knows which pieces it has on disk.
	for deadline := time.Now().Add(10 * time.Second); time.Now().Before(deadline); time.Sleep(20 * time.Millisecond) {
		state := held.torrent.PieceState(6)
		if state.Ok && !state.Checking {
			break
		}
	}

	// A player just sought to piece 5; piece 0 is an older position.
	source.Want([]int{5, 0}, 2*testPieceLength)
	if priority(5) != torrent.PiecePriorityNow || priority(6) != torrent.PiecePriorityNow {
		t.Fatalf("seek target priorities = %v, %v", priority(5), priority(6))
	}
	if priority(0) != torrent.PiecePriorityHigh {
		t.Fatalf("older want priority = %v", priority(0))
	}
	// Nobody wants piece 5 any more: it falls back to the rest of the torrent.
	source.Want([]int{0}, testPieceLength)
	if priority(5) == torrent.PiecePriorityNow || priority(0) != torrent.PiecePriorityNow {
		t.Fatalf("after the player moved on: piece 5 %v, piece 0 %v", priority(5), priority(0))
	}
}
