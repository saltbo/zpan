package downloader

import (
	"context"
	"testing"
)

// engineStub is a downloader that only names itself, for routing tests.
type engineStub struct {
	name    string
	sources []string
	adopter TorrentAdopter
	pieces  TorrentPieceSource
}

func (e *engineStub) Name() string                { return e.name }
func (e *engineStub) Capabilities() Capabilities  { return Capabilities{SourceTypes: e.sources} }
func (e *engineStub) Start(context.Context) error { return nil }
func (e *engineStub) Stop(context.Context) error  { return nil }
func (e *engineStub) Check(context.Context) error { return nil }
func (e *engineStub) InspectTask(context.Context, DownloadTask) (TaskSnapshot, bool, error) {
	return TaskSnapshot{}, false, nil
}
func (e *engineStub) Download(context.Context, DownloadTask, ProgressReporter) (Result, error) {
	return Result{}, nil
}

// adoptingStub is a BitTorrent engine that takes torrents over.
type adoptingStub struct{ engineStub }

func (a *adoptingStub) AdoptTorrent(context.Context, DownloadTask, []byte) (*Seed, error) {
	return &Seed{Engine: a.name}, nil
}

// streamingStub is the streaming engine.
type streamingStub struct{ engineStub }

func (s *streamingStub) SetAdopter(adopter TorrentAdopter) { s.adopter = adopter }
func (s *streamingStub) PieceSource(DownloadTask) (TorrentPieceSource, bool) {
	return s.pieces, s.pieces != nil
}

type pieceSourceStub struct{}

func (pieceSourceStub) Want([]int, int64)                             {}
func (pieceSourceStub) ReadPiece(context.Context, int) ([]byte, bool) { return nil, false }

func magnetTask(listOnly bool) DownloadTask {
	return DownloadTask{ID: "t", Source: Source{Type: "magnet"}, Destination: Destination{ListOnly: listOnly}}
}

// [spec: torrents/stream-engine-runs-stremthru-adds]
func TestManagerRunsStremThruAddsOnTheStreamingEngine(t *testing.T) {
	bt := &adoptingStub{engineStub{name: "qbittorrent", sources: []string{"http", "magnet", "torrent_url"}}}
	stream := &streamingStub{engineStub{name: streamEngineName, sources: []string{"magnet", "torrent", "torrent_url"}, pieces: pieceSourceStub{}}}
	m := NewManagerWithDownloaders(bt, stream)

	// The server knows the downloader by its configured engine alone.
	if got := m.Name(); got != "qbittorrent" {
		t.Fatalf("engine name = %q", got)
	}
	if got, _ := m.selectDownloader(magnetTask(true)); got != Downloader(stream) {
		t.Fatalf("a StremThru add ran on %s", got.Name())
	}
	if got, _ := m.selectDownloader(magnetTask(false)); got != Downloader(bt) {
		t.Fatalf("a remote download ran on %s", got.Name())
	}
	if source, ok := m.PieceSource(magnetTask(true)); !ok || source == nil {
		t.Fatal("the streaming engine's pieces are not used")
	}
	if _, ok := m.PieceSource(magnetTask(false)); ok {
		t.Fatal("a remote download has an engine piece source")
	}

	wireAdopter([]Downloader{bt, stream})
	if stream.adopter != TorrentAdopter(bt) {
		t.Fatal("the streaming engine cannot hand torrents to qBittorrent")
	}
}

func TestManagerRunsStremThruAddsOnTheBitTorrentEngineWithoutStreaming(t *testing.T) {
	bt := &engineStub{name: "aria2", sources: []string{"http", "magnet", "torrent_url"}}
	m := NewManagerWithDownloaders(bt)
	if got, err := m.selectDownloader(magnetTask(true)); err != nil || got != Downloader(bt) {
		t.Fatalf("a StremThru add without a streaming engine: %v", err)
	}
	if contains(m.Capabilities(), TorrentStreamCapability) {
		t.Fatal("an engine without metadata reported streaming")
	}
	wireAdopter([]Downloader{bt})
}

func contains(values []string, want string) bool {
	for _, value := range values {
		if value == want {
			return true
		}
	}
	return false
}
