package stream

import (
	"cmp"
	"net"
	"slices"
	"time"

	"github.com/anacrolix/torrent"

	"github.com/saltbo/zpan/internal/downloader"
	"github.com/saltbo/zpan/pkg/downloaders/core"
)

const (
	// The most peers, trackers and files a report lists, as qBittorrent's do.
	maxReportedPeers    = 20
	maxReportedTrackers = 20
	maxReportedFiles    = 50
)

// rates are a torrent's transfer rates in bytes per second: the data it
// fetched and the data it sent to peers.
type rates struct {
	download int64
	upload   int64
}

// rateMeter turns the torrent's byte counters into rates between samples.
type rateMeter struct {
	at         time.Time
	downloaded int64
	uploaded   int64
}

func newRateMeter(t *torrent.Torrent, now time.Time) *rateMeter {
	return &rateMeter{at: now, downloaded: t.BytesCompleted(), uploaded: uploadedBytes(t)}
}

func (m *rateMeter) sample(t *torrent.Torrent, now time.Time) rates {
	return m.advance(now, t.BytesCompleted(), uploadedBytes(t))
}

// advance is the rates since the last sample, given the byte counters now.
func (m *rateMeter) advance(now time.Time, downloaded int64, uploaded int64) rates {
	elapsed := now.Sub(m.at).Seconds()
	var out rates
	if elapsed > 0 {
		out.download = int64(float64(max(0, downloaded-m.downloaded)) / elapsed)
		out.upload = int64(float64(max(0, uploaded-m.uploaded)) / elapsed)
	}
	m.at, m.downloaded, m.uploaded = now, downloaded, uploaded
	return out
}

func uploadedBytes(t *torrent.Torrent) int64 {
	stats := t.Stats()
	return stats.BytesWrittenData.Int64()
}

func (e *Engine) runtime(t *torrent.Torrent, r rates) *downloader.TaskRuntime {
	stats := t.Stats()
	connections := int64(stats.ActivePeers)
	seeders := int64(stats.ConnectedSeeders)
	leechers := max(0, connections-seeders)
	known := int64(stats.TotalPeers)
	uploaded := stats.BytesWrittenData.Int64()
	upload := r.upload
	phase := "downloading"
	if t.Info() == nil {
		phase = "metadata"
	}
	out := &downloader.TaskRuntime{
		Engine:      engineName,
		Phase:       phase,
		State:       phase,
		Connections: &connections,
		Torrent: &downloader.TorrentRuntime{
			InfoHash: t.InfoHash().HexString(),
			Name:     t.Name(),
			Seeders:  &seeders,
			Leechers: &leechers,
			Peers:    &known,
		},
		// Seeding carries what the engine sent to peers; Progress.Upload is the
		// upload to storage, which the task runner reports.
		Seeding: &downloader.SeedingRuntime{
			UploadedBytes:        &uploaded,
			UploadBytesPerSecond: &upload,
		},
		Progress: &downloader.RuntimeProgress{
			Download: downloader.TransferProgress{Bytes: t.BytesCompleted(), Bps: r.download},
		},
		Trackers: trackers(t),
		Peers:    e.peers(t),
		Files:    files(t),
	}
	if t.Info() != nil && r.download > 0 {
		eta := t.BytesMissing() / r.download
		out.ETASeconds = &eta
	}
	return out
}

// trackers lists the torrent's trackers. The engine does not expose how an
// announce went, so their status stays unknown.
func trackers(t *torrent.Torrent) []downloader.Tracker {
	var out []downloader.Tracker
	mi := t.Metainfo()
	for _, tier := range mi.UpvertedAnnounceList() {
		for _, url := range tier {
			if len(out) >= maxReportedTrackers {
				return out
			}
			out = append(out, downloader.Tracker{URL: url})
		}
	}
	return out
}

// peers lists the connected peers, the fastest first.
func (e *Engine) peers(t *torrent.Torrent) []downloader.Peer {
	// The piece count is unknown until the metadata arrives.
	pieces := 0
	if t.Info() != nil {
		pieces = t.NumPieces()
	}
	type connected struct {
		peer downloader.Peer
		rate float64
	}
	var all []connected
	for _, conn := range t.PeerConns() {
		if conn.RemoteAddr == nil {
			continue
		}
		stats := conn.Stats()
		address := conn.RemoteAddr.String()
		down := int64(stats.DownloadRate)
		up := int64(stats.LastWriteUploadRate)
		peer := downloader.Peer{Address: address, DownloadBps: &down, UploadBps: &up}
		if name, ok := conn.PeerClientName.Load().(string); ok {
			peer.Client = name
		}
		if pieces > 0 {
			progress := min(1, float64(stats.RemotePieceCount)/float64(pieces))
			peer.Progress = &progress
		}
		host, _, err := net.SplitHostPort(address)
		if err != nil {
			host = address
		}
		core.ApplyPeerRegion(&peer, host, "", e.cfg.GeoIP)
		all = append(all, connected{peer: peer, rate: stats.DownloadRate})
	}
	slices.SortStableFunc(all, func(a, b connected) int {
		return cmp.Or(cmp.Compare(b.rate, a.rate), cmp.Compare(a.peer.Address, b.peer.Address))
	})
	out := make([]downloader.Peer, 0, min(len(all), maxReportedPeers))
	for _, item := range all[:min(len(all), maxReportedPeers)] {
		out = append(out, item.peer)
	}
	return out
}

// files lists the torrent's files once its metadata arrived. The engine
// downloads every file, so each is selected.
func files(t *torrent.Torrent) []downloader.File {
	if t.Info() == nil {
		return nil
	}
	var out []downloader.File
	for _, file := range t.Files() {
		if file.Length() <= 0 {
			continue
		}
		completed := file.BytesCompleted()
		selected := true
		out = append(out, downloader.File{
			Path:           file.DisplayPath(),
			Size:           file.Length(),
			CompletedBytes: &completed,
			Selected:       &selected,
		})
		if len(out) >= maxReportedFiles {
			break
		}
	}
	return out
}
