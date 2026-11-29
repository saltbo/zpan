package downloader

import (
	"bytes"
	"context"
	"crypto/sha1"
	"errors"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"time"

	"github.com/saltbo/zpan/internal/client"
	"github.com/saltbo/zpan/pkg/torrentmeta"
)

// Streaming a torrent while it downloads (ADR 0022). While a
// task fills a torrent, the downloader asks the server which pieces players
// want, takes the verified pieces from there on as they complete, and uploads
// runs of them as chunks. The server checks every piece again before it stores
// a chunk. The built-in streaming engine hands over its pieces and fetches the
// wanted ones first; for any other engine the pieces are read from its files
// on disk and checked here, and the engine at most downloads in order.

// torrentStreamAPI is the part of the server API streaming needs. A client
// without it streams nothing.
type torrentStreamAPI interface {
	TorrentStreamState(ctx context.Context, taskID string) (client.TorrentStreamState, error)
	PutTorrentStreamChunk(ctx context.Context, taskID string, firstPiece int, data []byte) error
}

// While players want pieces the streamer reads the wants every
// torrentStreamPollInterval. When nobody does and the hub rings it as soon as
// a player waits, it reads them only on a ring, or every
// torrentStreamIdleInterval in case a ring was lost.
var (
	torrentStreamPollInterval = 2 * time.Second
	torrentStreamIdleInterval = time.Minute
)

type torrentStreamer struct {
	api    torrentStreamAPI
	taskID string
	info   torrentmeta.Info
	source TorrentPieceSource
	log    *slog.Logger
	cancel context.CancelFunc
	done   chan struct{}
	// rung carries the hub's stream rings for this task; ringable says whether
	// the hub rings at all.
	rung     chan struct{}
	ringable func() bool
}

// diskPieceSource reads the pieces of an engine that does not serve them
// itself from the files it writes, and checks each against the dictionary.
type diskPieceSource struct {
	taskDir string
	info    torrentmeta.Info
	log     *slog.Logger
	// prepare has the engine download in order; it runs once, when a player
	// first wants a piece.
	prepare  func(context.Context) error
	prepared bool
	// intact are pieces whose hash matched; a piece stays intact once it did.
	intact map[int]bool
}

func (d *diskPieceSource) Want(pieces []int, _ int64) {
	if len(pieces) == 0 || d.prepared {
		return
	}
	d.prepared = true
	if err := d.prepare(context.Background()); err != nil {
		d.log.Warn("the engine cannot download in order for streaming", "error", err)
	}
}

func (d *diskPieceSource) ReadPiece(_ context.Context, piece int) ([]byte, bool) {
	data, err := ReadTorrentPiece(d.taskDir, d.info, piece)
	if err != nil {
		return nil, false
	}
	if !d.intact[piece] {
		sum := sha1.Sum(data)
		if !bytes.Equal(sum[:], d.info.PieceHash(piece)) {
			return nil, false
		}
		d.intact[piece] = true
	}
	return data, true
}

// streamTorrent starts streaming the task's torrent once its metadata is
// reported, unless it streams already or the server API cannot take chunks.
func (w *TaskRunner) streamTorrent(ctx context.Context, log *slog.Logger, task client.DownloadTask) {
	report := w.reportState(task.ID)
	if report == nil || report.info == nil || report.info.PieceCount() == 0 {
		return
	}
	api, ok := w.api.(torrentStreamAPI)
	if !ok {
		return
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.streams == nil {
		w.streams = map[string]*torrentStreamer{}
	}
	if _, running := w.streams[task.ID]; running {
		return
	}
	streamCtx, cancel := context.WithCancel(ctx)
	streamLog := log.With("stream", true)
	source, ok := w.downloader.PieceSource(downloadTask(task))
	streamLog.Info("streaming torrent pieces", "from_engine", ok)
	if !ok {
		source = &diskPieceSource{
			taskDir: filepath.Join(w.cfg.DownloadDir, task.ID),
			info:    *report.info,
			log:     streamLog,
			prepare: func(ctx context.Context) error {
				return w.downloader.PrepareTorrentStream(ctx, downloadTask(task))
			},
			intact: map[int]bool{},
		}
	}
	streamer := &torrentStreamer{
		api:      api,
		taskID:   task.ID,
		info:     *report.info,
		source:   source,
		log:      streamLog,
		cancel:   cancel,
		done:     make(chan struct{}),
		rung:     make(chan struct{}, 1),
		ringable: w.streamRingable,
	}
	w.streams[task.ID] = streamer
	go streamer.run(streamCtx)
}

// stopTorrentStream stops streaming the task's torrent and waits for an upload
// in flight to end.
func (w *TaskRunner) stopTorrentStream(taskID string) {
	w.mu.Lock()
	streamer := w.streams[taskID]
	delete(w.streams, taskID)
	w.mu.Unlock()
	if streamer != nil {
		streamer.cancel()
		<-streamer.done
	}
}

// ringStream hands a stream ring from the hub to the task's streamer.
func (w *TaskRunner) ringStream(taskID string) {
	w.mu.Lock()
	streamer := w.streams[taskID]
	w.mu.Unlock()
	if streamer == nil {
		return
	}
	select {
	case streamer.rung <- struct{}{}:
	default:
	}
}

func (w *TaskRunner) streamRingable() bool {
	return w.wake != nil && w.wake.StreamReady()
}

func (s *torrentStreamer) run(ctx context.Context) {
	defer close(s.done)
	timer := time.NewTimer(0)
	defer timer.Stop()
	for {
		wanted, err := s.tick(ctx)
		switch {
		case ctx.Err() != nil:
			return
		case client.IsConflict(err) || client.IsStatus(err, http.StatusNotFound):
			// The task no longer fills a downloading torrent: it became ready,
			// or another download took it over.
			s.log.Info("torrent no longer streams from this task", "error", err)
			return
		case err != nil:
			s.log.Warn("failed to stream torrent pieces", "error", err)
		}
		wait := torrentStreamPollInterval
		if !wanted && err == nil && s.ringable != nil && s.ringable() {
			wait = torrentStreamIdleInterval
		}
		timer.Reset(wait)
		select {
		case <-ctx.Done():
			return
		case <-timer.C:
		case <-s.rung:
		}
	}
}

// tick tells the source which pieces are wanted, then uploads, for each wanted
// piece, the verified pieces from there on that the server does not hold, up
// to the readahead, stopping at the first piece not downloaded yet.
func (s *torrentStreamer) tick(ctx context.Context) (bool, error) {
	state, err := s.api.TorrentStreamState(ctx, s.taskID)
	if err != nil {
		return false, err
	}
	s.source.Want(state.Wants, state.ReadaheadBytes)
	if len(state.Wants) == 0 {
		return false, nil
	}
	stored := storedPieces(state.Chunks)
	readahead := max(1, int((state.ReadaheadBytes+state.PieceLength-1)/state.PieceLength))
	for _, want := range state.Wants {
		end := min(state.PieceCount, want+readahead)
		if err := s.uploadRuns(ctx, state, stored, want, end); err != nil {
			return true, err
		}
	}
	return true, nil
}

func storedPieces(chunks []client.TorrentStreamChunk) map[int]bool {
	stored := map[int]bool{}
	for _, chunk := range chunks {
		for piece := chunk.FirstPiece; piece < chunk.FirstPiece+chunk.PieceCount; piece++ {
			stored[piece] = true
		}
	}
	return stored
}

// firstChunkBytes is how much the first chunk after a wanted piece carries: a
// player waits for it, so it goes up as soon as it is small enough to arrive
// quickly. Each next chunk doubles, up to the server's limit.
var firstChunkBytes int64 = 1 << 20

// uploadRuns uploads pieces [from, to) that the server does not hold, as runs
// of consecutive intact pieces, the first of at most firstChunkBytes and the
// next ones twice as large each up to maxChunkBytes (a run always holds at
// least one piece).
func (s *torrentStreamer) uploadRuns(ctx context.Context, state client.TorrentStreamState, stored map[int]bool, from, to int) error {
	limit := min(firstChunkBytes, state.MaxChunkBytes)
	var run bytes.Buffer
	first := -1
	flush := func() error {
		if first < 0 {
			return nil
		}
		data := run.Bytes()
		count := 0
		for size := int64(0); size < int64(len(data)); count++ {
			size += s.info.PieceSize(first + count)
		}
		if err := s.api.PutTorrentStreamChunk(ctx, s.taskID, first, data); err != nil {
			return err
		}
		s.log.Debug("uploaded stream chunk", "first_piece", first, "pieces", count, "bytes", len(data))
		for piece := first; piece < first+count; piece++ {
			stored[piece] = true
		}
		run.Reset()
		first = -1
		limit = min(limit*2, state.MaxChunkBytes)
		return nil
	}
	for piece := from; piece < to; piece++ {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if stored[piece] {
			if err := flush(); err != nil {
				return err
			}
			continue
		}
		data, ok := s.source.ReadPiece(ctx, piece)
		if !ok {
			// The engine fetches from here on; the next tick goes on.
			break
		}
		if first >= 0 && int64(run.Len()+len(data)) > limit {
			if err := flush(); err != nil {
				return err
			}
		}
		if first < 0 {
			first = piece
		}
		run.Write(data)
	}
	return flush()
}

// ReadTorrentPiece reads the piece's bytes from the files of the torrent under
// the task folder; padding files read as zeros.
func ReadTorrentPiece(taskDir string, info torrentmeta.Info, piece int) ([]byte, error) {
	start := int64(piece) * info.PieceLength
	size := info.PieceSize(piece)
	if piece < 0 || size <= 0 {
		return nil, errors.New("piece out of range")
	}
	out := make([]byte, size)
	end := start + size
	for _, file := range info.Files {
		fileEnd := file.Offset + file.Size
		if fileEnd <= start || file.Offset >= end || file.Size == 0 {
			continue
		}
		from := max(start, file.Offset)
		to := min(end, fileEnd)
		if file.Padding {
			continue
		}
		f, err := openTorrentFile(taskDir, info, file)
		if err != nil {
			return nil, err
		}
		// A file shorter than its size is still being written: io.EOF.
		_, err = f.ReadAt(out[from-start:to-start], from-file.Offset)
		_ = f.Close()
		if err != nil {
			return nil, err
		}
	}
	return out, nil
}

// openTorrentFile opens a torrent file where the engine writes it: under a
// folder named after the torrent, or, for a single-file torrent, as the file
// itself, in the task folder. qBittorrent may keep an incomplete file with a
// `.!qB` suffix.
func openTorrentFile(taskDir string, info torrentmeta.Info, file torrentmeta.File) (*os.File, error) {
	rel := filepath.FromSlash(file.Path)
	candidates := []string{filepath.Join(taskDir, info.Name, rel), filepath.Join(taskDir, rel)}
	var err error
	for _, candidate := range candidates {
		for _, path := range []string{candidate, candidate + ".!qB"} {
			var f *os.File
			if f, err = os.Open(path); err == nil {
				return f, nil
			}
		}
	}
	return nil, err
}
