package downloader

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/saltbo/zpan/internal/client"
	"github.com/saltbo/zpan/internal/config"
)

const shutdownPayload = "shutdown payload"

// shutdownAPI assigns its first tasks on the first heartbeat and offers the
// late task on every heartbeat after it.
type shutdownAPI struct {
	mu         sync.Mutex
	tasks      map[string]client.DownloadTask
	first      []string
	late       string
	beats      int
	heartbeats []client.Heartbeat
	statuses   map[string][]string
	draft      client.ObjectDraft
	patched    chan string
}

func newShutdownAPI(uploadURL string, first []string, late string) *shutdownAPI {
	api := &shutdownAPI{
		tasks:    map[string]client.DownloadTask{},
		first:    first,
		late:     late,
		statuses: map[string][]string{},
		draft: client.ObjectDraft{
			ID:     "object-1",
			Name:   "payload.bin",
			Upload: testUploadInstructions("session-1", int64(len(shutdownPayload)), uploadURL),
		},
		patched: make(chan string, 64),
	}
	for _, id := range append(slices.Clone(first), late) {
		if id != "" {
			api.tasks[id] = clientHTTPTask(id, "assigned", "https://example.com/"+id, "payload.bin")
		}
	}
	return api
}

func (a *shutdownAPI) Heartbeat(_ context.Context, heartbeat client.Heartbeat) (client.HeartbeatResult, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.heartbeats = append(a.heartbeats, heartbeat)
	a.beats++
	ids := a.first
	if a.beats > 1 {
		ids = []string{a.late}
	}
	var assignments []client.DownloadTask
	for _, id := range ids {
		if task, ok := a.tasks[id]; ok {
			assignments = append(assignments, task)
		}
	}
	return client.HeartbeatResult{Assignments: assignments}, nil
}

func (a *shutdownAPI) UpdateTask(_ context.Context, id string, patch client.TaskPatch) (client.DownloadTask, error) {
	a.mu.Lock()
	task := applyTaskPatch(a.tasks[id], patch)
	a.tasks[id] = task
	if state := patch.State(); state != "" {
		a.statuses[id] = append(a.statuses[id], state)
	}
	a.mu.Unlock()
	if state := patch.State(); state != "" {
		a.patched <- id + ":" + state
	}
	return task, nil
}

func (a *shutdownAPI) taskStatuses(id string) []string {
	a.mu.Lock()
	defer a.mu.Unlock()
	return slices.Clone(a.statuses[id])
}

// drainingHeartbeats are the heartbeats that offer the server fewer slots than
// the downloader has: a draining downloader offers none.
func (a *shutdownAPI) drainingHeartbeats(maxTasks int) []client.Heartbeat {
	a.mu.Lock()
	defer a.mu.Unlock()
	var draining []client.Heartbeat
	for _, heartbeat := range a.heartbeats {
		if heartbeat.MaxConcurrentTasks < maxTasks && heartbeat.MaxConcurrentTasks == heartbeat.CurrentTasks {
			draining = append(draining, heartbeat)
		}
	}
	return draining
}

func (a *shutdownAPI) AssignedTasks(context.Context) ([]client.DownloadTask, error) { return nil, nil }
func (a *shutdownAPI) LocalResultTasks(context.Context) ([]client.DownloadTask, error) {
	return nil, nil
}
func (a *shutdownAPI) SeedingTasks(context.Context) ([]client.DownloadTask, error) { return nil, nil }
func (a *shutdownAPI) CreateFolder(context.Context, string, string, string, client.OnConflict) (client.ObjectDraft, error) {
	return client.ObjectDraft{}, nil
}
func (a *shutdownAPI) CreateObject(context.Context, string, string, int64, string, client.OnConflict, string) (client.ObjectDraft, error) {
	return a.draft, nil
}
func (a *shutdownAPI) CompleteObjectUpload(context.Context, string, string, string, []client.CompletedObjectUploadPart) (client.ObjectDraft, error) {
	return client.ObjectDraft{ID: a.draft.ID, Name: a.draft.Name}, nil
}
func (a *shutdownAPI) AbortObjectUploadSession(context.Context, string, string, string) error {
	return nil
}
func (a *shutdownAPI) DeleteObject(context.Context, string, string) error { return nil }
func (a *shutdownAPI) FindObject(context.Context, string, string, string) (client.ObjectEntry, bool, error) {
	return client.ObjectEntry{}, false, nil
}
func (a *shutdownAPI) PutMediaMetadata(context.Context, string, string, any) error { return nil }

// shutdownDownloader finishes every task at once except "downloading", which
// runs until it is stopped.
type shutdownDownloader struct{ dir string }

func (d *shutdownDownloader) Name() string { return "http" }
func (d *shutdownDownloader) Capabilities() Capabilities {
	return Capabilities{SourceTypes: []string{"http"}}
}
func (d *shutdownDownloader) Start(context.Context) error { return nil }
func (d *shutdownDownloader) Stop(context.Context) error  { return nil }
func (d *shutdownDownloader) Check(context.Context) error { return nil }
func (d *shutdownDownloader) InspectTask(context.Context, DownloadTask) (TaskSnapshot, bool, error) {
	return TaskSnapshot{}, false, nil
}
func (d *shutdownDownloader) Download(ctx context.Context, task DownloadTask, _ ProgressReporter) (Result, error) {
	if task.ID == "downloading" {
		<-ctx.Done()
		return Result{}, ctx.Err()
	}
	path := filepath.Join(d.dir, task.ID, task.Name())
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return Result{}, err
	}
	if err := os.WriteFile(path, []byte(shutdownPayload), 0o644); err != nil {
		return Result{}, err
	}
	return Result{Path: path, Name: task.Name(), Size: int64(len(shutdownPayload))}, nil
}

// blockingUpload accepts an upload only once release closes; until then the
// request hangs, like a large upload still in flight.
type blockingUpload struct {
	server  *httptest.Server
	started chan struct{}
	release chan struct{}
}

func newBlockingUpload(t *testing.T) *blockingUpload {
	t.Helper()
	upload := &blockingUpload{started: make(chan struct{}), release: make(chan struct{})}
	var once sync.Once
	upload.server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Read the body first: the server notices a dropped client only then.
		_, _ = io.Copy(io.Discard, r.Body)
		once.Do(func() { close(upload.started) })
		select {
		case <-upload.release:
		case <-r.Context().Done():
			return
		}
		w.Header().Set("ETag", `"etag-1"`)
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(upload.server.Close)
	return upload
}

type shutdownRun struct {
	drain context.CancelFunc
	force context.CancelFunc
	done  chan error
}

func startShutdownRunner(t *testing.T, api *shutdownAPI, grace time.Duration, maxTasks int) *shutdownRun {
	t.Helper()
	original := registeredDownloaders
	registeredDownloaders = nil
	Register("http", true, func(Config) bool { return true }, func(cfg Config) (Downloader, error) {
		return &shutdownDownloader{dir: cfg.DownloadDir}, nil
	})
	runner := NewTaskRunnerWithAPI(config.Config{
		Engine:             "http",
		DownloadDir:        t.TempDir(),
		PollInterval:       5 * time.Millisecond,
		MaxConcurrentTasks: maxTasks,
		ShutdownTimeout:    grace,
	}, api)
	runner.logger = quietLogger()
	drainCtx, drain := context.WithCancel(context.Background())
	forceCtx, force := context.WithCancel(context.Background())
	run := &shutdownRun{drain: drain, force: force, done: make(chan error, 1)}
	go func() { run.done <- runner.RunGraceful(drainCtx, forceCtx) }()
	t.Cleanup(func() {
		force()
		select {
		case <-run.done:
		case <-time.After(15 * time.Second):
			t.Error("runner did not stop")
		}
		registeredDownloaders = original
	})
	return run
}

func waitPatch(t *testing.T, api *shutdownAPI, want string) {
	t.Helper()
	timeout := time.After(5 * time.Second)
	for {
		select {
		case got := <-api.patched:
			if got == want {
				return
			}
		case <-timeout:
			t.Fatalf("expected task patch %q", want)
		}
	}
}

func waitClosed(t *testing.T, ch <-chan struct{}, what string) {
	t.Helper()
	select {
	case <-ch:
	case <-time.After(5 * time.Second):
		t.Fatalf("timed out waiting for %s", what)
	}
}

func waitRunExit(t *testing.T, run *shutdownRun, within time.Duration) {
	t.Helper()
	select {
	case err := <-run.done:
		if err != nil {
			t.Fatalf("expected a clean exit, got %v", err)
		}
		run.done <- nil // let the cleanup see it too
	case <-time.After(within):
		t.Fatalf("runner did not exit within %s", within)
	}
}

// [spec: download-tasks/downloader-drain-uploads]
func TestRunnerDrainFinishesUploadsBeforeExiting(t *testing.T) {
	upload := newBlockingUpload(t)
	api := newShutdownAPI(upload.server.URL, []string{"uploading", "downloading"}, "late")
	run := startShutdownRunner(t, api, time.Minute, 2)

	waitClosed(t, upload.started, "the upload to start")
	waitPatch(t, api, "downloading:downloading")
	run.drain()

	waitPatch(t, api, "downloading:interrupted")
	waitFor(t, func() bool { return len(api.drainingHeartbeats(2)) > 0 })
	select {
	case err := <-run.done:
		t.Fatalf("runner exited with an upload in flight: %v", err)
	default:
	}
	close(upload.release)

	waitRunExit(t, run, 5*time.Second)
	if got := api.taskStatuses("uploading"); got[len(got)-1] != "completed" {
		t.Fatalf("expected the in-flight upload to complete, got %v", got)
	}
	if got := api.taskStatuses("late"); len(got) != 0 {
		t.Fatalf("expected no new task while draining, got %v", got)
	}
	for _, heartbeat := range api.drainingHeartbeats(2) {
		if heartbeat.SocketConnected {
			t.Fatalf("expected the hub socket closed while draining, got %#v", heartbeat)
		}
	}
}

// [spec: download-tasks/downloader-drain-timeout]
func TestRunnerDrainInterruptsUploadsPastTheGracePeriod(t *testing.T) {
	upload := newBlockingUpload(t)
	api := newShutdownAPI(upload.server.URL, []string{"uploading"}, "")
	run := startShutdownRunner(t, api, 100*time.Millisecond, 1)

	waitClosed(t, upload.started, "the upload to start")
	started := time.Now()
	run.drain()

	waitRunExit(t, run, 5*time.Second)
	if elapsed := time.Since(started); elapsed < 100*time.Millisecond {
		t.Fatalf("expected the runner to wait out the grace period, exited after %s", elapsed)
	}
	if got := api.taskStatuses("uploading"); got[len(got)-1] != "interrupted" {
		t.Fatalf("expected the unfinished upload reported interrupted, got %v", got)
	}
}

// [spec: download-tasks/downloader-stop-at-once]
func TestRunnerSecondStopSkipsTheGracePeriod(t *testing.T) {
	upload := newBlockingUpload(t)
	api := newShutdownAPI(upload.server.URL, []string{"uploading"}, "")
	run := startShutdownRunner(t, api, time.Hour, 2)

	waitClosed(t, upload.started, "the upload to start")
	run.drain()
	waitFor(t, func() bool { return len(api.drainingHeartbeats(2)) > 0 })
	run.force()

	waitRunExit(t, run, 5*time.Second)
	if got := api.taskStatuses("uploading"); got[len(got)-1] != "interrupted" {
		t.Fatalf("expected the unfinished upload reported interrupted, got %v", got)
	}
}
