// Package stream is the downloader's built-in streaming engine
// (ADR 0022). It runs StremThru adds, which players start
// watching while they download: it fetches the pieces players want first,
// wherever they seek, and hands its verified pieces to the uploader. Once a
// torrent is complete it is handed to the configured qBittorrent, which seeds
// and manages it like any of its tasks.
package stream

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"sync"
	"time"

	g "github.com/anacrolix/generics"
	"github.com/anacrolix/torrent"
	"github.com/anacrolix/torrent/metainfo"
	"github.com/anacrolix/torrent/storage"
	"golang.org/x/time/rate"

	"github.com/saltbo/zpan/internal/downloader"
	"github.com/saltbo/zpan/pkg/downloaders/core"
	"github.com/saltbo/zpan/pkg/torrentmeta"
)

func init() {
	downloader.RegisterStreamEngine(New)
}

const (
	engineName = "stream"
	// The largest .torrent file a torrent URL may serve.
	maxTorrentFileBytes = 16 << 20
	// How many wanted pieces are fetched as urgently as the engine can.
	urgentPieces = 2
)

type Engine struct {
	cfg        downloader.Config
	log        *slog.Logger
	client     *torrent.Client
	completion storage.PieceCompletion
	// trackers is where the trackers added to every torrent come from; nil
	// when the client runs without trackers.
	trackers *core.TrackerSource

	mu      sync.Mutex
	tasks   map[string]*torrentEntry
	adopter downloader.TorrentAdopter

	// configure adjusts the client before it starts; tests use it to stay
	// off the network.
	configure func(*torrent.ClientConfig)
}

// torrentEntry is one torrent the engine holds for a task.
type torrentEntry struct {
	torrent *torrent.Torrent
	// announceList is the torrent's own trackers, from its magnet link or
	// .torrent file, without the downloader's configured ones.
	announceList metainfo.AnnounceList
	storage      storage.ClientImplCloser
	dir          string
	source       *pieceSource
}

func New(cfg downloader.Config) (downloader.Downloader, error) {
	return &Engine{cfg: cfg, log: slog.Default().With("downloader", engineName), tasks: map[string]*torrentEntry{}}, nil
}

func (e *Engine) Name() string { return engineName }

func (e *Engine) Capabilities() downloader.Capabilities {
	return downloader.Capabilities{SourceTypes: []string{"magnet", "torrent", "torrent_url"}}
}

// SetAdopter sets the engine that takes over finished torrents.
func (e *Engine) SetAdopter(adopter downloader.TorrentAdopter) {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.adopter = adopter
}

func (e *Engine) Start(ctx context.Context) error {
	stateDir := filepath.Join(e.cfg.StateDir, "stream")
	if err := os.MkdirAll(stateDir, 0o755); err != nil {
		return err
	}
	completion, err := storage.NewBoltPieceCompletion(stateDir)
	if err != nil {
		return fmt.Errorf("open piece completion: %w", err)
	}
	clientCfg := torrent.NewDefaultClientConfig()
	clientCfg.DataDir = stateDir
	clientCfg.ListenPort = e.cfg.StreamListenPort
	clientCfg.Seed = true
	if limit := e.cfg.StreamDownloadLimit; limit > 0 {
		clientCfg.DownloadRateLimiter = rate.NewLimiter(rate.Limit(limit), int(max(limit, 1<<20)))
	}
	if limit := e.cfg.StreamUploadLimit; limit > 0 {
		clientCfg.UploadRateLimiter = rate.NewLimiter(rate.Limit(limit), int(max(limit, 1<<20)))
	}
	clientCfg.Slogger = slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: slog.LevelWarn}))
	if e.configure != nil {
		e.configure(clientCfg)
	}
	client, err := torrent.NewClient(clientCfg)
	if err != nil {
		_ = completion.Close()
		return fmt.Errorf("start streaming engine: %w", err)
	}
	e.client = client
	e.completion = completion
	if clientCfg.DisableTrackers {
		return nil
	}
	e.trackers = &core.TrackerSource{List: e.cfg.BTTrackers, URL: e.cfg.BTTrackerListURL}
	// Fetch the list now, so the first add does not wait for it.
	_ = e.trackers.Trackers()
	return nil
}

func (e *Engine) Stop(context.Context) error {
	e.mu.Lock()
	for id, held := range e.tasks {
		held.torrent.Drop()
		_ = held.storage.Close()
		delete(e.tasks, id)
	}
	e.mu.Unlock()
	var errs []error
	if e.client != nil {
		errs = append(errs, e.client.Close()...)
	}
	if e.completion != nil {
		errs = append(errs, e.completion.Close())
	}
	return errors.Join(errs...)
}

func (e *Engine) Check(context.Context) error {
	if e.client == nil {
		return errors.New("streaming engine is not started")
	}
	return nil
}

func (e *Engine) taskDir(task downloader.DownloadTask) string {
	return filepath.Join(e.cfg.DownloadDir, task.ID)
}

// spec is what to add for the task: the .torrent kept beside an earlier run of
// the task, the magnet link, or the .torrent its URL serves.
func (e *Engine) spec(ctx context.Context, task downloader.DownloadTask) (*torrent.TorrentSpec, error) {
	if data, err := core.ReadMetadata(e.taskDir(task), ""); err == nil {
		return specFromTorrentFile(data)
	}
	if task.SourceType() == "magnet" {
		return torrent.TorrentSpecFromMagnetUri(task.SourceURI())
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, task.SourceURI(), nil)
	if err != nil {
		return nil, err
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return nil, fmt.Errorf("fetch torrent: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("fetch torrent: %s", resp.Status)
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, maxTorrentFileBytes))
	if err != nil {
		return nil, fmt.Errorf("fetch torrent: %w", err)
	}
	return specFromTorrentFile(data)
}

func specFromTorrentFile(data []byte) (*torrent.TorrentSpec, error) {
	mi, err := metainfo.Load(bytes.NewReader(data))
	if err != nil {
		return nil, fmt.Errorf("read torrent: %w", err)
	}
	return torrent.TorrentSpecFromMetaInfoErr(mi)
}

// add adds the task's torrent, or returns the one the engine holds already.
func (e *Engine) add(ctx context.Context, task downloader.DownloadTask) (*torrentEntry, error) {
	e.mu.Lock()
	held := e.tasks[task.ID]
	e.mu.Unlock()
	if held != nil {
		return held, nil
	}
	if e.client == nil {
		return nil, errors.New("streaming engine is not started")
	}
	dir := e.taskDir(task)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil, err
	}
	spec, err := e.spec(ctx, task)
	if err != nil {
		return nil, err
	}
	// Files land under the task folder exactly as qBittorrent's Original
	// layout puts them, so qBittorrent can take them over in place.
	files := storage.NewFileOpts(storage.NewFileClientOpts{
		ClientBaseDir:   dir,
		PieceCompletion: sharedCompletion{e.completion},
		UsePartFiles:    g.Some(false),
	})
	spec.Storage = files
	announceList := metainfo.AnnounceList(spec.Trackers).Clone()
	if e.trackers != nil {
		for _, tracker := range e.trackers.Trackers() {
			spec.Trackers = append(spec.Trackers, []string{tracker})
		}
	}
	t, _, err := e.client.AddTorrentSpec(spec)
	if err != nil {
		_ = files.Close()
		return nil, err
	}
	// The piece source exists from the start, so the uploader never misses it
	// for the disk reader while the metadata is still arriving.
	held = &torrentEntry{
		torrent:      t,
		announceList: announceList,
		storage:      files,
		dir:          dir,
		source:       &pieceSource{torrent: t, dir: dir, prioritized: map[int]bool{}},
	}
	e.mu.Lock()
	e.tasks[task.ID] = held
	e.mu.Unlock()
	return held, nil
}

// sharedCompletion is the engine's piece completion as one torrent's storage
// sees it: closing the storage, when the engine lets the torrent go, leaves it
// open for every other torrent. The engine closes it when it stops.
type sharedCompletion struct{ storage.PieceCompletion }

func (sharedCompletion) Close() error { return nil }

func (s sharedCompletion) Persistent() bool {
	persistent, ok := s.PieceCompletion.(storage.PieceCompletionPersistenter)
	return ok && persistent.Persistent()
}

// release drops the task's torrent from the engine, keeping its files.
func (e *Engine) release(taskID string) {
	e.mu.Lock()
	held := e.tasks[taskID]
	delete(e.tasks, taskID)
	e.mu.Unlock()
	if held == nil {
		return
	}
	held.torrent.Drop()
	_ = held.storage.Close()
	if held.source != nil {
		held.source.detach()
	}
}

func (e *Engine) Download(ctx context.Context, task downloader.DownloadTask, progress downloader.ProgressReporter) (downloader.Result, error) {
	held, err := e.add(ctx, task)
	if err != nil {
		return downloader.Result{}, err
	}
	t := held.torrent
	if err := e.waitForInfo(ctx, t, progress); err != nil {
		return downloader.Result{}, err
	}
	metadata, err := held.torrentFile()
	if err != nil {
		return downloader.Result{}, err
	}
	if err := core.SaveMetadata(held.dir, metadata); err != nil {
		return downloader.Result{}, err
	}
	held.source.setMetadata(metadata)
	t.DownloadAll()

	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	meter := newRateMeter(t, time.Now())
	for t.BytesMissing() > 0 {
		select {
		case <-ctx.Done():
			return downloader.Result{}, ctx.Err()
		case now := <-ticker.C:
			if err := progress(e.update(t, meter.sample(t, now))); err != nil {
				return downloader.Result{}, err
			}
		}
	}
	if err := progress(e.update(t, rates{})); err != nil {
		return downloader.Result{}, err
	}

	result, err := core.ResultFromPath(task, held.dir, t.Info().BestName())
	if err != nil {
		return downloader.Result{}, err
	}
	result.Seed = e.handOff(ctx, task, metadata)
	return result, nil
}

// handOff releases a finished torrent and, where seeding is on and an adopter
// is configured, has it take the torrent over. Without one the torrent is not
// seeded further.
func (e *Engine) handOff(ctx context.Context, task downloader.DownloadTask, metadata []byte) *downloader.Seed {
	e.release(task.ID)
	e.mu.Lock()
	adopter := e.adopter
	e.mu.Unlock()
	if !e.cfg.SeedEnabled || adopter == nil {
		return nil
	}
	seed, err := adopter.AdoptTorrent(ctx, task, metadata)
	if err != nil {
		e.log.Warn("failed to hand the finished torrent over for seeding", "task_id", task.ID, "error", err)
		return nil
	}
	e.log.Info("handed the finished torrent over for seeding", "task_id", task.ID, "engine", seed.Engine)
	return seed
}

func (e *Engine) waitForInfo(ctx context.Context, t *torrent.Torrent, progress downloader.ProgressReporter) error {
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-t.GotInfo():
			return nil
		case <-ticker.C:
			if err := progress(e.update(t, rates{})); err != nil {
				return err
			}
		}
	}
}

// torrentFile is the task's .torrent file: the info dictionary as the swarm
// sent it, with the torrent's own trackers only. The configured trackers are
// added each time the engine adds the torrent, so a resumed task takes the
// list configured then.
func (held *torrentEntry) torrentFile() ([]byte, error) {
	var buf bytes.Buffer
	mi := held.torrent.Metainfo()
	mi.AnnounceList = held.announceList
	if err := mi.Write(&buf); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

func (e *Engine) update(t *torrent.Torrent, r rates) downloader.ProgressUpdate {
	out := downloader.ProgressUpdate{Downloaded: t.BytesCompleted(), Bps: r.download, Runtime: e.runtime(t, r)}
	if t.Info() != nil {
		total := t.Length()
		out.Total = &total
	}
	return out
}

func (e *Engine) InspectTask(_ context.Context, task downloader.DownloadTask) (downloader.TaskSnapshot, bool, error) {
	e.mu.Lock()
	held := e.tasks[task.ID]
	e.mu.Unlock()
	if held != nil {
		return downloader.TaskSnapshot{
			State:      downloader.TaskStateDownloading,
			Downloaded: held.torrent.BytesCompleted(),
			Runtime:    e.runtime(held.torrent, rates{}),
		}, true, nil
	}
	// A task an earlier run started is resumed from the .torrent kept beside
	// it: the download path adds it again and finds its finished pieces.
	if _, err := core.ReadMetadata(e.taskDir(task), ""); err == nil {
		return downloader.TaskSnapshot{State: downloader.TaskStateDownloading}, true, nil
	}
	return downloader.TaskSnapshot{}, false, nil
}

func (e *Engine) TorrentMetadata(_ context.Context, task downloader.DownloadTask) ([]byte, error) {
	e.mu.Lock()
	held := e.tasks[task.ID]
	e.mu.Unlock()
	if held != nil {
		if held.torrent.Info() == nil {
			return nil, downloader.ErrTorrentMetadataPending
		}
		return held.torrentFile()
	}
	return core.ReadMetadata(e.taskDir(task), "")
}

func (e *Engine) ResetTask(_ context.Context, task downloader.DownloadTask) error {
	e.release(task.ID)
	return os.RemoveAll(e.taskDir(task))
}

func (e *Engine) PieceSource(task downloader.DownloadTask) (downloader.TorrentPieceSource, bool) {
	e.mu.Lock()
	defer e.mu.Unlock()
	held := e.tasks[task.ID]
	if held == nil {
		return nil, false
	}
	return held.source, true
}

// pieceSource hands over the verified pieces of a torrent the engine holds,
// fetching the wanted ones first. Once the engine let the torrent go, its
// files are complete on disk and pieces are read from them.
type pieceSource struct {
	mu          sync.Mutex
	torrent     *torrent.Torrent
	dir         string
	metadata    []byte
	info        *torrentmeta.Info
	prioritized map[int]bool
}

// setMetadata keeps the .torrent file, to read pieces from disk once the engine
// lets the torrent go.
func (s *pieceSource) setMetadata(metadata []byte) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.metadata = metadata
}

func (s *pieceSource) detach() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.torrent = nil
}

func (s *pieceSource) Want(pieces []int, readahead int64) {
	s.mu.Lock()
	t := s.torrent
	s.mu.Unlock()
	if t == nil || t.Info() == nil {
		return
	}
	pieceLength := t.Info().PieceLength
	window := max(1, int((readahead+pieceLength-1)/pieceLength))
	// The most recent want is where a player just sought or reads now: its
	// first pieces come before anything else, then its readahead. Older wants,
	// such as a position the player left or the container index, come next.
	want := map[int]torrent.PiecePriority{}
	for n, first := range pieces {
		for i := 0; i < window && first+i < t.NumPieces(); i++ {
			prio := torrent.PiecePriorityHigh
			switch {
			case n == 0 && i < urgentPieces:
				prio = torrent.PiecePriorityNow
			case n == 0:
				prio = torrent.PiecePriorityReadahead
			}
			if current, ok := want[first+i]; !ok || prio > current {
				want[first+i] = prio
			}
		}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	for piece := range s.prioritized {
		if _, ok := want[piece]; !ok {
			t.Piece(piece).SetPriority(torrent.PiecePriorityNormal)
			delete(s.prioritized, piece)
		}
	}
	for piece, prio := range want {
		t.Piece(piece).SetPriority(prio)
		s.prioritized[piece] = true
	}
}

func (s *pieceSource) ReadPiece(ctx context.Context, piece int) ([]byte, bool) {
	s.mu.Lock()
	t := s.torrent
	s.mu.Unlock()
	if t == nil {
		return s.readFromDisk(piece)
	}
	info := t.Info()
	if info == nil || piece < 0 || piece >= t.NumPieces() || !t.PieceState(piece).Complete {
		return nil, false
	}
	offset := int64(piece) * info.PieceLength
	size := min(info.PieceLength, t.Length()-offset)
	reader := t.NewReader()
	defer reader.Close()
	reader.SetReadahead(0)
	readCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	reader.SetContext(readCtx)
	if _, err := reader.Seek(offset, io.SeekStart); err != nil {
		return nil, false
	}
	data := make([]byte, size)
	if _, err := io.ReadFull(reader, data); err != nil {
		return nil, false
	}
	return data, true
}

func (s *pieceSource) readFromDisk(piece int) ([]byte, bool) {
	s.mu.Lock()
	if s.info == nil {
		if dict, err := torrentmeta.InfoDict(s.metadata); err == nil {
			if parsed, err := torrentmeta.Parse(dict); err == nil {
				s.info = &parsed
			}
		}
	}
	info := s.info
	s.mu.Unlock()
	if info == nil || piece < 0 || piece >= info.PieceCount() {
		return nil, false
	}
	data, err := downloader.ReadTorrentPiece(s.dir, *info, piece)
	return data, err == nil
}
