package downloader

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"runtime"
	"runtime/debug"
	"sync"
	"time"

	"github.com/saltbo/zpan/internal/buildinfo"
	"github.com/saltbo/zpan/internal/client"
	"github.com/saltbo/zpan/internal/config"
	"github.com/saltbo/zpan/pkg/geoip"
	"github.com/saltbo/zpan/pkg/system"
)

const maxTaskErrorMessageLength = 1000
const localResultRemovedRuntimeState = "local_result_removed"

var errTaskPausing = errors.New("task pausing")
var errTaskCanceling = errors.New("task canceling")
var errTaskSuspended = errors.New("task suspended")
var errEngineExited = errors.New("managed downloader engine exited")

// The shutdown causes wrap context.Canceled: an HTTP request stopped with a
// cause returns the cause, and the task paths treat context.Canceled as "the
// downloader stopped, report the task interrupted".
var errDownloaderDraining = fmt.Errorf("downloader is shutting down: %w", context.Canceled)
var errShutdownGraceExpired = fmt.Errorf("shutdown grace period expired: %w", context.Canceled)

type taskWorkStage int

const (
	taskWorkStageDownload taskWorkStage = iota
	taskWorkStageUploadExistingResult
)

type TaskRunner struct {
	cfg        config.Config
	api        apiClient
	downloader *Manager
	uploader   *Uploader
	seeds      *SeedManager
	hub        *HubSocket
	progress   *progressReporter
	geoIP      *geoip.DB
	logger     *slog.Logger
	running    map[string]context.CancelCauseFunc
	reports    map[string]*torrentReport
	streams    map[string]*torrentStreamer
	speeds     map[string]transferSpeeds
	attempts   map[string]int
	uploading  map[string]bool
	draining   bool
	wg         sync.WaitGroup
	mu         sync.Mutex
	attemptMu  sync.Mutex
}

type transferSpeeds struct {
	downloadBps int64
	uploadBps   int64
}

type apiClient interface {
	Heartbeat(context.Context, client.Heartbeat) (client.HeartbeatResult, error)
	AssignedTasks(context.Context) ([]client.DownloadTask, error)
	LocalResultTasks(context.Context) ([]client.DownloadTask, error)
	SeedingTasks(context.Context) ([]client.DownloadTask, error)
	UpdateTask(context.Context, string, client.TaskPatch) (client.DownloadTask, error)
	CreateFolder(context.Context, string, string, string, client.OnConflict) (client.ObjectDraft, error)
	CreateObject(context.Context, string, string, int64, string, client.OnConflict, string) (client.ObjectDraft, error)
	CompleteObjectUpload(context.Context, string, string, string, []client.CompletedObjectUploadPart) (client.ObjectDraft, error)
	AbortObjectUploadSession(context.Context, string, string, string) error
	DeleteObject(context.Context, string, string) error
	FindObject(context.Context, string, string, string) (client.ObjectEntry, bool, error)
	PutMediaMetadata(context.Context, string, string, any) error
}

func NewTaskRunner(cfg config.Config) (*TaskRunner, error) {
	if cfg.Token == "" {
		return nil, errors.New("token is required")
	}
	api, err := client.New(cfg.ServerURL, cfg.Token)
	if err != nil {
		return nil, err
	}
	return NewTaskRunnerWithAPI(cfg, api), nil
}

func NewTaskRunnerWithAPI(cfg config.Config, api apiClient) *TaskRunner {
	runner := &TaskRunner{
		cfg:      cfg,
		api:      api,
		logger:   slog.Default(),
		running:  map[string]context.CancelCauseFunc{},
		reports:  map[string]*torrentReport{},
		speeds:   map[string]transferSpeeds{},
		attempts: map[string]int{},
	}
	var channel progressChannel
	if dialer, ok := api.(hubDialer); ok {
		runner.hub = NewHubSocket(dialer.DialHub, func() *slog.Logger { return runner.logger })
		runner.hub.OnStream(runner.ringStream)
		channel = runner.hub
	}
	runner.progress = newProgressReporter(api, channel)
	runner.uploader = NewUploader(api, runner.setTaskTransferSpeed, runner.progress)
	runner.seeds = NewSeedManager(cfg, api, func() *slog.Logger { return runner.logger }, func() *Manager { return runner.downloader }, runner.runningTaskIDs, runner.localResultTaskIDs)
	return runner
}

// Run stops at once when ctx ends.
func (w *TaskRunner) Run(ctx context.Context) error {
	return w.RunGraceful(ctx, ctx)
}

// RunGraceful drains when drainCtx ends: it takes no new tasks, closes the
// hub socket, stops tasks that are still downloading, and lets uploads finish
// for up to cfg.ShutdownTimeout. When forceCtx ends, or the grace period runs
// out, every remaining task stops and is reported interrupted so the server
// can run it again.
func (w *TaskRunner) RunGraceful(drainCtx, forceCtx context.Context) error {
	if err := os.MkdirAll(w.cfg.DownloadDir, 0o755); err != nil {
		return err
	}
	w.logger.Info("downloader starting",
		"server_url", w.cfg.ServerURL,
		"engine", w.cfg.Engine,
		"download_dir", w.cfg.DownloadDir,
		"state_dir", w.cfg.StateDir,
		"geoip_db", w.cfg.GeoIPDBPath,
		"poll_interval", w.cfg.PollInterval.String(),
		"max_concurrent_tasks", w.cfg.MaxConcurrentTasks,
		"seed_enabled", w.cfg.SeedEnabled,
		"seed_duration", w.cfg.SeedDuration.String(),
		"seed_cache_limit", w.cfg.SeedCacheLimit,
		"seed_ratio", w.cfg.SeedRatio,
	)
	geoIP, err := geoip.Open(w.cfg.GeoIPDBPath)
	if err != nil {
		return fmt.Errorf("open geoip database: %w", err)
	}
	w.geoIP = geoIP
	if w.geoIP != nil {
		w.logger.Info("geoip database loaded", "path", w.cfg.GeoIPDBPath)
		defer w.geoIP.Close()
	}
	// runCtx is cancelled by forceCtx, by the end of a drain, or by the
	// downloader manager when a managed subprocess dies. The latter surfaces
	// errEngineExited so the supervisor restarts this process.
	runCtx, cancelRun := context.WithCancelCause(forceCtx)
	defer cancelRun(nil)

	w.downloader = NewManager(w.cfg, w.geoIP, w.logger)
	if err := w.downloader.Start(runCtx, func(err error) {
		cancelRun(fmt.Errorf("%w: %v", errEngineExited, err))
	}); err != nil {
		return err
	}
	defer w.downloader.Stop(context.Background())

	w.logger.Info("downloader started", "engine", w.downloader.Name())
	w.seeds.Restore(runCtx)
	w.seeds.Reconcile(runCtx)
	w.seeds.ClearStaleReports(runCtx)
	pollTimer := time.NewTimer(0)
	defer pollTimer.Stop()
	seedCleanupTicker := time.NewTicker(time.Minute)
	defer seedCleanupTicker.Stop()
	seedReportTicker := time.NewTicker(retainedSeedReportInterval)
	defer seedReportTicker.Stop()
	progressCtx, stopProgress := context.WithCancel(runCtx)
	progressDone := make(chan struct{})
	go func() {
		defer close(progressDone)
		w.progress.Run(progressCtx, func() *slog.Logger { return w.logger })
	}()
	defer func() {
		stopProgress()
		<-progressDone
	}()
	var wakeSignals <-chan struct{}
	wakeCtx, stopWake := context.WithCancel(runCtx)
	defer stopWake()
	if w.hub != nil {
		wakeSignals = w.hub.Signals()
		wakeDone := make(chan struct{})
		go func() {
			defer close(wakeDone)
			w.hub.Run(wakeCtx)
		}()
		defer func() {
			stopWake()
			<-wakeDone
		}()
	}

	drainRequested := drainCtx.Done()
	var drained <-chan struct{}
	var graceExpired <-chan time.Time
	for {
		select {
		case <-drainRequested:
			drainRequested = nil
			stopWake()
			drained = w.drain()
			if w.cfg.ShutdownTimeout > 0 {
				graceTimer := time.NewTimer(w.cfg.ShutdownTimeout)
				defer graceTimer.Stop()
				graceExpired = graceTimer.C
			} else {
				cancelRun(context.Cause(drainCtx))
			}
		case <-drained:
			drained = nil
			w.logger.Info("in-flight uploads finished")
			cancelRun(context.Cause(drainCtx))
		case <-graceExpired:
			w.logger.Warn("shutdown grace period expired; interrupting remaining tasks", "running", w.currentTasks())
			cancelRun(errShutdownGraceExpired)
		case <-runCtx.Done():
			cause := context.Cause(runCtx)
			w.seeds.ReportStopped(context.WithoutCancel(runCtx))
			w.waitForTasks()
			if errors.Is(cause, errEngineExited) {
				// The downloader manager already logged the process exit.
				return cause
			}
			w.logger.Info("downloader stopped", "reason", cause)
			return nil
		case <-pollTimer.C:
			nextPoll, err := w.tickAndNextPoll(runCtx)
			if err != nil {
				w.logger.Error("downloader tick failed", "error", err)
				nextPoll = w.localPollInterval()
			}
			pollTimer.Reset(nextPoll)
		case <-wakeSignals:
			// The server rang: poll now instead of at the scheduled time.
			if !pollTimer.Stop() {
				select {
				case <-pollTimer.C:
				default:
				}
			}
			pollTimer.Reset(0)
		case <-seedCleanupTicker.C:
			w.seeds.Cleanup(runCtx)
		case <-seedReportTicker.C:
			w.seeds.Restore(runCtx)
			w.seeds.Reconcile(runCtx)
			w.seeds.Report(runCtx)
		}
	}
}

func (w *TaskRunner) tick(ctx context.Context) error {
	_, err := w.tickAndNextPoll(ctx)
	return err
}

func (w *TaskRunner) tickAndNextPoll(ctx context.Context) (time.Duration, error) {
	if w.isDraining() && w.currentTasks() == 0 {
		// The drain is over and the runner is about to stop.
		return w.localPollInterval(), nil
	}
	var heartbeat client.HeartbeatResult
	if err := callAPI(ctx, w.logger, "heartbeat", func(ctx context.Context) error {
		var err error
		heartbeat, err = w.api.Heartbeat(ctx, w.heartbeat())
		return err
	}); err != nil {
		return 0, err
	}
	for _, task := range heartbeat.Controls {
		if task.DeleteRequested() {
			w.ackStoppedControlTask(ctx, task)
			continue
		}
		if w.cancelRunning(task) {
			continue
		}
		w.ackStoppedControlTask(ctx, task)
	}
	w.logger.Debug("poll completed", "assigned_tasks", len(heartbeat.Assignments), "control_tasks", len(heartbeat.Controls), "running", w.currentTasks())
	for _, task := range heartbeat.Assignments {
		taskLogger := w.taskLogger(task)
		if task.UploadToken() == "" {
			taskLogger.Warn("assigned task skipped because upload token is missing")
			continue
		}
		taskCtx, ok := w.startTask(ctx, task.ID)
		if !ok {
			taskLogger.Debug("assigned task skipped because worker is already busy")
			continue
		}
		go w.process(taskCtx, task)
	}
	return w.remotePollInterval(heartbeat), nil
}

func (w *TaskRunner) updateTask(ctx context.Context, id string, patch client.TaskPatch) (client.DownloadTask, error) {
	var task client.DownloadTask
	err := callAPI(ctx, w.logger, "update task", func(ctx context.Context) error {
		var err error
		task, err = w.api.UpdateTask(ctx, id, patch)
		return err
	})
	return task, err
}

func (w *TaskRunner) remotePollInterval(heartbeat client.HeartbeatResult) time.Duration {
	if heartbeat.NextPollAfterSeconds <= 0 {
		return w.localPollInterval()
	}
	return time.Duration(heartbeat.NextPollAfterSeconds) * time.Second
}

func (w *TaskRunner) localPollInterval() time.Duration {
	if w.cfg.PollInterval > 0 {
		return w.cfg.PollInterval
	}
	return 5 * time.Second
}

func (w *TaskRunner) process(ctx context.Context, task client.DownloadTask) {
	defer w.finish(task.ID)
	log := w.taskLogger(task)
	if w.canReportTorrent(task) {
		w.setReportState(task.ID, &torrentReport{})
	}
	defer w.recoverTaskPanic(ctx, task.ID, log)
	log.Info("task started", "source_uri", task.SourceURI(), "target_folder", task.TargetFolder())
	if err := w.resetTaskForAttempt(ctx, task, log); err != nil {
		msg := taskErrorMessage(err)
		log.Error("failed to reset task for restart", "attempt", task.Attempt(), "error", err)
		if _, updateErr := w.updateTask(ctx, task.ID, client.TaskPatch{Status: "failed", ErrorMessage: &msg}); updateErr != nil {
			log.Error("failed to mark task failed", "error", updateErr)
		}
		return
	}
	currentDetail := task.Runtime()
	if nextTaskWorkStage(task) == taskWorkStageUploadExistingResult {
		w.uploadExistingResult(ctx, log, task, currentDetail)
		return
	}

	w.downloadThenUpload(ctx, log, task, currentDetail)
}

func (w *TaskRunner) downloadThenUpload(
	ctx context.Context,
	log *slog.Logger,
	task client.DownloadTask,
	currentDetail *client.DownloadTaskRuntime,
) {
	// Marking the task downloading is also the credit gate: the server charges the
	// first unit on this transition and answers with the authoritative status. If
	// it comes back suspended, don't pull a single byte. (ProgressReporter reports below
	// stay pure telemetry — control still flows through the poll.)
	if updated, err := w.updateTask(ctx, task.ID, client.TaskPatch{Status: "downloading"}); err != nil {
		log.Warn("failed to mark task downloading", "error", err)
	} else if updated.State() == "suspended" {
		log.Warn("task suspended before download started; insufficient credits")
		return
	}

	defer w.stopTorrentStream(task.ID)
	var lastProgressLog time.Time
	// ProgressReporter reporting is pure telemetry: it never decides whether to stop.
	// Control transitions (pause/cancel/suspend) arrive through the task poll
	// and cancel this context; a failed report just gets logged and retried.
	result, err := w.downloader.Download(ctx, downloadTask(task), func(update ProgressUpdate) error {
		downloaded := update.Downloaded
		total := update.Total
		bps := update.Bps
		detail := update.Runtime
		w.setTaskTransferSpeed(task.ID, transferSpeeds{downloadBps: bps})
		zpanDetail := withDownloadRuntime(zpanRuntime(detail), downloaded, total, bps)
		if zpanDetail != nil {
			currentDetail = zpanDetail
		}
		if updateErr := w.progress.Report(ctx, task.ID, progressKindDownload, downloadProgressPatch(downloaded, total, bps), zpanDetail); updateErr != nil {
			log.Warn("failed to report task progress", "downloaded_bytes", downloaded, "total_bytes", optionalInt64(total), "bps", bps, "error", updateErr)
		}
		if time.Since(lastProgressLog) >= 10*time.Second {
			log.Debug("task download progress", "downloaded_bytes", downloaded, "total_bytes", optionalInt64(total), "bps", bps)
			lastProgressLog = time.Now()
		}
		if report := w.reportState(task.ID); report != nil {
			w.reportDuringDownload(ctx, log, task, report, w.cancelFunc(task.ID))
			w.streamTorrent(ctx, log, task)
		}
		return nil
	})
	if err != nil {
		if errors.Is(err, context.Canceled) {
			if errors.Is(context.Cause(ctx), errTaskPausing) {
				if _, updateErr := w.updateTask(context.WithoutCancel(ctx), task.ID, client.TaskPatch{Status: "paused"}); updateErr != nil {
					log.Error("failed to mark task paused", "error", updateErr)
				}
				log.Info("task paused by control action")
				return
			}
			if errors.Is(context.Cause(ctx), errTaskCanceling) {
				w.completeCancellation(ctx, log, task)
				return
			}
			if errors.Is(context.Cause(ctx), errTaskSuspended) {
				// The server already moved the task to suspended (billing); the
				// poll told us to stop. Don't touch its status.
				log.Info("task stopped because it was suspended")
				return
			}
			if errors.Is(context.Cause(ctx), errTaskSettledByServer) {
				w.dropSettledTask(context.WithoutCancel(ctx), log, task)
				return
			}
			zero := int64(0)
			downloaded, total := downloadCheckpoint(currentDetail)
			if _, updateErr := w.updateTask(context.WithoutCancel(ctx), task.ID, client.TaskPatch{
				Status:   "interrupted",
				Progress: downloadProgressPatch(downloaded, total, zero),
				Runtime:  interruptedRuntime(currentDetail),
			}); updateErr != nil {
				log.Error("failed to mark task interrupted after shutdown", "error", updateErr)
			}
			log.Info("task stopped by context cancellation")
			return
		}
		msg := taskErrorMessage(err)
		log.Error("task download failed", "error", err)
		patch := client.TaskPatch{Status: "failed", ErrorMessage: &msg}
		if cleanupErr := w.cleanupTerminalTask(ctx, task); cleanupErr != nil {
			log.Error("failed to clean failed download", "error", cleanupErr)
			msg = taskErrorMessage(errors.Join(err, cleanupErr))
		} else {
			patch.Runtime = &client.DownloadTaskRuntime{Phase: "error", State: localResultRemovedRuntimeState}
		}
		if _, updateErr := w.updateTask(ctx, task.ID, patch); updateErr != nil {
			log.Error("failed to mark task failed", "error", updateErr)
		}
		return
	}

	log.Debug("task download completed", "path", result.Path, "name", result.Name, "size", result.Size)
	w.uploadAndComplete(ctx, log, task, result, currentDetail)
}

func (w *TaskRunner) uploadExistingResult(
	ctx context.Context,
	log *slog.Logger,
	task client.DownloadTask,
	currentDetail *client.DownloadTaskRuntime,
) {
	snapshot, found, err := w.downloader.InspectTask(ctx, downloadTask(task))
	if err != nil {
		msg := taskErrorMessage(err)
		log.Error("failed to inspect downloader runtime task", "error", err)
		if _, updateErr := w.updateTask(ctx, task.ID, client.TaskPatch{Status: "failed", ErrorMessage: &msg}); updateErr != nil {
			log.Error("failed to mark task failed", "error", updateErr)
		}
		return
	}
	if !found {
		msg := "download task is missing from downloader runtime"
		log.Error("failed to inspect downloader runtime task", "error", msg)
		if _, updateErr := w.updateTask(ctx, task.ID, client.TaskPatch{Status: "failed", ErrorMessage: &msg}); updateErr != nil {
			log.Error("failed to mark task failed", "error", updateErr)
		}
		return
	}
	if snapshot.State != TaskStateCompleted || snapshot.Result == nil {
		// The server checkpoint routed us here to upload an already-finished
		// download, but the engine isn't reporting it complete yet — e.g. aria2
		// is re-checking on-disk files after a restart, or the download was lost
		// and must resume. Fall back to the download path, which attaches/resumes
		// and uploads on completion, instead of failing the task.
		log.Info(
			"runtime not ready for direct upload; resuming via download path",
			"runtime_state", snapshot.State,
			"downloaded", snapshot.Downloaded,
			"total", optionalInt64(snapshot.Total),
			"has_result", snapshot.Result != nil,
		)
		w.downloadThenUpload(ctx, log, task, currentDetail)
		return
	}
	log.Info("using completed runtime result", "path", snapshot.Result.Path, "name", snapshot.Result.Name, "size", snapshot.Result.Size)
	w.uploadAndComplete(ctx, log, task, *snapshot.Result, currentDetail)
}

func (w *TaskRunner) recoverTaskPanic(ctx context.Context, taskID string, log *slog.Logger) {
	value := recover()
	if value == nil {
		return
	}
	err := fmt.Errorf("panic: %v", value)
	msg := taskErrorMessage(err)
	log.Error("task panicked", "panic", value, "stack", string(debug.Stack()))
	if _, updateErr := w.updateTask(context.WithoutCancel(ctx), taskID, client.TaskPatch{Status: "failed", ErrorMessage: &msg}); updateErr != nil {
		log.Error("failed to mark task failed after panic", "error", updateErr)
	}
}

func nextTaskWorkStage(task client.DownloadTask) taskWorkStage {
	if task.State() == "uploading" {
		return taskWorkStageUploadExistingResult
	}
	runtime := task.Runtime()
	if runtime != nil && runtime.State == localResultRemovedRuntimeState {
		return taskWorkStageDownload
	}
	if task.State() != "assigned" && task.State() != "downloading" && task.State() != "interrupted" {
		return taskWorkStageDownload
	}
	if task.Status.Progress.Upload.Bytes > 0 {
		return taskWorkStageUploadExistingResult
	}
	if runtime != nil && (runtime.Phase == "uploading" || runtime.Phase == "completed") {
		return taskWorkStageUploadExistingResult
	}
	if task.Status.Progress.Download.TotalBytes != nil &&
		*task.Status.Progress.Download.TotalBytes > 0 &&
		task.Status.Progress.Download.Bytes >= *task.Status.Progress.Download.TotalBytes {
		return taskWorkStageUploadExistingResult
	}
	return taskWorkStageDownload
}

func (w *TaskRunner) resetTaskForAttempt(ctx context.Context, task client.DownloadTask, log *slog.Logger) error {
	attempt := task.Attempt()
	if attempt <= 0 {
		return fmt.Errorf("download task has invalid attempt %d", attempt)
	}
	if w.cfg.StateDir == "" {
		seen := w.memoryAttempt(task.ID)
		if seen == attempt {
			return nil
		}
		if attempt > 1 {
			if err := w.resetRuntimeTask(ctx, task, log); err != nil {
				return err
			}
		}
		w.setMemoryAttempt(task.ID, attempt)
		return nil
	}
	w.attemptMu.Lock()
	defer w.attemptMu.Unlock()

	ledger, err := loadAttemptLedger(w.cfg.StateDir)
	if err != nil {
		return fmt.Errorf("load attempt ledger: %w", err)
	}
	seen := ledger.Attempts[task.ID]
	if seen == attempt {
		return nil
	}
	if attempt > 1 {
		if err := w.resetRuntimeTask(ctx, task, log); err != nil {
			return err
		}
	}
	ledger.Attempts[task.ID] = attempt
	if err := saveAttemptLedger(w.cfg.StateDir, ledger); err != nil {
		return fmt.Errorf("save attempt ledger: %w", err)
	}
	return nil
}

func (w *TaskRunner) memoryAttempt(taskID string) int {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.attempts[taskID]
}

func (w *TaskRunner) setMemoryAttempt(taskID string, attempt int) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.attempts == nil {
		w.attempts = map[string]int{}
	}
	w.attempts[taskID] = attempt
}

func (w *TaskRunner) resetRuntimeTask(ctx context.Context, task client.DownloadTask, log *slog.Logger) error {
	w.seeds.CleanupTask(ctx, task.ID, "restart")
	log.Info("resetting downloader runtime task", "attempt", task.Attempt())
	if err := w.downloader.ResetTask(ctx, downloadTask(task)); err != nil {
		return fmt.Errorf("reset downloader runtime task: %w", err)
	}
	return nil
}

func (w *TaskRunner) cleanupDeletedTask(ctx context.Context, log *slog.Logger, task client.DownloadTask) error {
	reason := "deleted"
	w.seeds.CleanupTask(ctx, task.ID, reason)
	if w.downloader == nil {
		return errors.New("downloader engine is unavailable for terminal cleanup")
	}
	if err := w.downloader.ResetTask(ctx, downloadTask(task)); err != nil {
		return fmt.Errorf("clean terminal downloader task: %w", err)
	}
	log.Info("cleaned terminal downloader task", "reason", reason)
	return nil
}

// Terminal tasks no longer own resumable files. Use a fresh bounded context:
// cancellation of the download must not cancel its cleanup or acknowledgment.
func (w *TaskRunner) cleanupTerminalTask(ctx context.Context, task client.DownloadTask) error {
	cleanupCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 30*time.Second)
	defer cancel()
	if w.downloader == nil {
		return errors.New("downloader engine is unavailable for terminal cleanup")
	}
	return w.downloader.ResetTask(cleanupCtx, downloadTask(task))
}

func (w *TaskRunner) completeCancellation(ctx context.Context, log *slog.Logger, task client.DownloadTask) {
	if err := w.cleanupTerminalTask(ctx, task); err != nil {
		log.Error("failed to clean canceled task", "error", err)
		return // Keep canceling so the next control poll retries cleanup.
	}
	reportCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 30*time.Second)
	defer cancel()
	if _, err := w.updateTask(reportCtx, task.ID, client.TaskPatch{
		Status:  "canceled",
		Runtime: &client.DownloadTaskRuntime{State: localResultRemovedRuntimeState},
	}); err != nil {
		log.Error("failed to mark task canceled", "error", err)
		return
	}
	log.Info("cleaned canceled task")
}

func (w *TaskRunner) uploadAndComplete(
	ctx context.Context,
	log *slog.Logger,
	task client.DownloadTask,
	result Result,
	currentDetail *client.DownloadTaskRuntime,
) {
	w.markUploading(task.ID)
	zero := int64(0)
	report := w.reportState(task.ID)
	var reportErr error
	if report != nil {
		reportErr = w.reportAfterDownload(ctx, log, task, report)
		if reportErr == nil && report.settled {
			w.dropSettledTask(ctx, log, task)
			return
		}
	}
	// Players keep streaming the torrent from its pieces while its files upload.
	w.streamTorrent(ctx, log, task)
	defer w.stopTorrentStream(task.ID)
	w.progress.Forget(task.ID)
	if _, err := w.updateTask(ctx, task.ID, client.TaskPatch{
		Status:   "uploading",
		Progress: downloadProgressPatch(result.Size, &result.Size, zero),
	}); err != nil {
		log.Error("failed to mark task uploading", "error", err)
	}
	task.Status.Progress.Download = *transferProgress(result.Size, &result.Size, zero)
	task.Status.Progress.Upload = *transferProgress(0, &result.Size, zero)
	task.Status.Runtime = currentDetail
	// The torrent's files are known before scraping, so the scraper lists every
	// one of them.
	result.TorrentPaths = torrentPaths(log, result, report)
	upload, cleanupOverlay := w.postProcess(ctx, log, task, result)
	defer cleanupOverlay()
	upload.TorrentPaths = result.TorrentPaths
	resultObjectID, err := "", reportErr
	if err == nil {
		resultObjectID, err = w.uploader.Upload(ctx, log, task, upload)
	}
	if err != nil {
		downloadedBytes := result.Size
		if errors.Is(err, context.Canceled) {
			if errors.Is(context.Cause(ctx), errTaskPausing) {
				if _, updateErr := w.updateTask(context.WithoutCancel(ctx), task.ID, client.TaskPatch{Status: "paused"}); updateErr != nil {
					log.Error("failed to mark task paused during upload", "error", updateErr)
				}
				log.Info("task upload paused by control action")
				return
			}
			if errors.Is(context.Cause(ctx), errTaskCanceling) {
				w.completeCancellation(ctx, log, task)
				return
			}
			if errors.Is(context.Cause(ctx), errTaskSuspended) {
				log.Info("task upload stopped because it was suspended")
				return
			}
			uploadingDetail := currentDetail
			if uploadingDetail == nil {
				uploadingDetail = &client.DownloadTaskRuntime{}
			}
			uploadingDetail.Phase = "uploading"
			uploadingDetail.Seeding = nil
			if _, updateErr := w.updateTask(context.WithoutCancel(ctx), task.ID, client.TaskPatch{
				Status: "interrupted",
				Progress: &client.DownloadTaskProgressPatch{
					Download: transferProgress(downloadedBytes, &downloadedBytes, zero),
					Upload:   transferProgress(0, &downloadedBytes, zero),
				},
				Runtime: interruptedRuntime(uploadingDetail),
			}); updateErr != nil {
				log.Error("failed to mark task interrupted after upload shutdown", "error", updateErr)
			}
			log.Info("task upload stopped by context cancellation")
			return
		}
		msg := taskErrorMessage(err)
		log.Error("failed to upload result", "error", err)
		if _, updateErr := w.updateTask(ctx, task.ID, client.TaskPatch{
			Status:       "failed",
			ErrorMessage: &msg,
			Progress: &client.DownloadTaskProgressPatch{
				Download: transferProgress(downloadedBytes, &downloadedBytes, zero),
				Upload:   transferProgress(0, &downloadedBytes, zero),
			},
			Runtime: currentDetail,
		}); updateErr != nil {
			log.Error("failed to mark task failed", "error", updateErr)
		}
		return
	}
	uploadedBytes := result.Size
	completedDetail := currentDetail
	if completedDetail == nil {
		completedDetail = &client.DownloadTaskRuntime{}
	}
	completedDetail.Phase = "completed"
	completedDetail.ETASeconds = nil
	completedDetail.Seeding = nil
	if _, err := w.updateTask(ctx, task.ID, client.TaskPatch{
		Status:         "completed",
		ResultObjectID: &resultObjectID,
		Progress: &client.DownloadTaskProgressPatch{
			Download: transferProgress(result.Size, &result.Size, zero),
			Upload:   transferProgress(uploadedBytes, &result.Size, zero),
		},
		Runtime: completedDetail,
	}); err != nil {
		log.Error("failed to mark task completed", "object_id", resultObjectID, "error", err)
		return
	}
	log.Debug("task completed", "object_id", resultObjectID)
	w.retainOrCleanup(ctx, log, task, result)
}

// retainOrCleanup keeps a completed download seeding, or removes it.
func (w *TaskRunner) retainOrCleanup(ctx context.Context, log *slog.Logger, task client.DownloadTask, result Result) {
	if w.seeds.Retain(ctx, task, result, log) {
		w.seeds.Report(ctx)
		w.seeds.Cleanup(ctx)
		return
	}
	if err := cleanupDownloadedResult(ctx, task, result); err != nil {
		log.Warn("failed to remove local downloaded result", "path", result.Path, "error", err)
	}
}

func withDownloadRuntime(detail *client.DownloadTaskRuntime, downloaded int64, total *int64, bps int64) *client.DownloadTaskRuntime {
	if detail == nil {
		detail = &client.DownloadTaskRuntime{}
	}
	detail.Progress = &client.DownloadTaskProgress{
		Download: *transferProgress(downloaded, total, bps),
		Upload:   client.DownloadTaskTransferProgress{Bytes: 0, TotalBytes: nil, BytesPerSecond: 0},
	}
	eta := downloadETA(downloaded, total, bps)
	if eta == nil {
		return detail
	}
	if detail.ETASeconds == nil {
		detail.ETASeconds = eta
	}
	return detail
}

func interruptedRuntime(runtime *client.DownloadTaskRuntime) *client.DownloadTaskRuntime {
	if runtime == nil {
		runtime = &client.DownloadTaskRuntime{}
	}
	runtime.Message = "Interrupted because the downloader stopped"
	return runtime
}

func downloadProgressPatch(downloaded int64, total *int64, bps int64) *client.DownloadTaskProgressPatch {
	return &client.DownloadTaskProgressPatch{Download: transferProgress(downloaded, total, bps)}
}

func uploadProgressPatch(uploaded int64, total int64, bps int64) *client.DownloadTaskProgressPatch {
	return &client.DownloadTaskProgressPatch{Upload: transferProgress(uploaded, &total, bps)}
}

func transferProgress(bytes int64, total *int64, bps int64) *client.DownloadTaskTransferProgress {
	return &client.DownloadTaskTransferProgress{Bytes: bytes, TotalBytes: total, BytesPerSecond: bps}
}

func downloadCheckpoint(runtime *client.DownloadTaskRuntime) (int64, *int64) {
	if runtime == nil || runtime.Progress == nil {
		return 0, nil
	}
	return runtime.Progress.Download.Bytes, runtime.Progress.Download.TotalBytes
}

func downloadETA(downloaded int64, total *int64, bps int64) *int64 {
	if total == nil || *total <= 0 || downloaded >= *total || bps <= 0 {
		return nil
	}
	remaining := *total - downloaded
	eta := (remaining + bps - 1) / bps
	return &eta
}

func uploadETA(progress *uploadProgress, bps int64) *int64 {
	if progress == nil || progress.totalBytes <= 0 || progress.uploaded >= progress.totalBytes || bps <= 0 {
		return nil
	}
	remaining := progress.totalBytes - progress.uploaded
	eta := (remaining + bps - 1) / bps
	return &eta
}

func (w *TaskRunner) startTask(ctx context.Context, taskID string) (context.Context, bool) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if _, exists := w.running[taskID]; exists {
		return nil, false
	}
	if w.draining || len(w.running) >= w.cfg.MaxConcurrentTasks {
		return nil, false
	}
	taskCtx, cancel := context.WithCancelCause(ctx)
	w.running[taskID] = cancel
	w.speeds[taskID] = transferSpeeds{}
	w.wg.Add(1)
	return taskCtx, true
}

func (w *TaskRunner) finish(taskID string) {
	w.mu.Lock()
	_, exists := w.running[taskID]
	if exists {
		delete(w.running, taskID)
		delete(w.speeds, taskID)
		delete(w.reports, taskID)
		delete(w.uploading, taskID)
	}
	w.mu.Unlock()
	if exists {
		w.progress.Forget(taskID)
		w.wg.Done()
		// A slot is free: poll now so queued work starts without waiting for
		// the idle pace.
		if w.hub != nil {
			w.hub.signal()
		}
	}
}

func (w *TaskRunner) reportState(taskID string) *torrentReport {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.reports[taskID]
}

func (w *TaskRunner) setReportState(taskID string, state *torrentReport) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.reports == nil {
		w.reports = map[string]*torrentReport{}
	}
	w.reports[taskID] = state
}

// cancelFunc stops a running task with a cause.
func (w *TaskRunner) cancelFunc(taskID string) context.CancelCauseFunc {
	w.mu.Lock()
	defer w.mu.Unlock()
	if cancel := w.running[taskID]; cancel != nil {
		return cancel
	}
	return func(error) {}
}

// markUploading records that a task reached its upload. A task the runner
// already stopped for a drain finds its context cancelled and reports itself
// interrupted.
func (w *TaskRunner) markUploading(taskID string) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if _, exists := w.running[taskID]; !exists {
		return
	}
	if w.uploading == nil {
		w.uploading = map[string]bool{}
	}
	w.uploading[taskID] = true
}

func (w *TaskRunner) isDraining() bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.draining
}

// drain stops taking tasks and stops every running task that has not reached
// its upload. The returned channel closes once no task is running.
func (w *TaskRunner) drain() <-chan struct{} {
	w.mu.Lock()
	w.draining = true
	uploads := 0
	for id, cancel := range w.running {
		if w.uploading[id] {
			uploads++
			continue
		}
		cancel(errDownloaderDraining)
	}
	running := len(w.running)
	w.mu.Unlock()
	w.logger.Info("downloader draining; send the signal again to stop at once",
		"uploading", uploads,
		"interrupted", running-uploads,
		"grace_period", w.cfg.ShutdownTimeout.String(),
	)
	done := make(chan struct{})
	go func() {
		w.wg.Wait()
		close(done)
	}()
	return done
}

func (w *TaskRunner) waitForTasks() {
	done := make(chan struct{})
	go func() {
		w.wg.Wait()
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(10 * time.Second):
		w.logger.Warn("timed out waiting for running tasks to stop", "running", w.currentTasks())
	}
}

func (w *TaskRunner) cancelRunning(task client.DownloadTask) bool {
	w.mu.Lock()
	cancel := w.running[task.ID]
	w.mu.Unlock()
	if cancel == nil {
		return false
	}
	w.taskLogger(task).Info("stopping running task from server state", "status", task.State())
	switch task.State() {
	case "pausing":
		cancel(errTaskPausing)
	case "suspended":
		cancel(errTaskSuspended)
	default:
		cancel(errTaskCanceling)
	}
	return true
}

func (w *TaskRunner) ackStoppedControlTask(ctx context.Context, task client.DownloadTask) {
	log := w.taskLogger(task)
	if task.DeleteRequested() {
		if err := w.cleanupDeletedTask(ctx, log, task); err != nil {
			log.Error("failed to clean deleted task", "error", err)
			return
		}
		if _, err := w.updateTask(ctx, task.ID, client.TaskPatch{CleanupCompleted: true}); err != nil {
			log.Error("failed to acknowledge deleted task cleanup", "error", err)
			return
		}
		log.Info("acknowledged deleted task cleanup")
		return
	}
	if task.State() == "pausing" {
		if _, err := w.updateTask(ctx, task.ID, client.TaskPatch{Status: "paused"}); err != nil {
			log.Error("failed to acknowledge paused task without local process", "error", err)
			return
		}
		log.Info("acknowledged paused task without local process")
		return
	}
	if task.State() == "canceling" {
		w.completeCancellation(ctx, log, task)
		return
	}
	if task.State() == "suspended" {
		log.Debug("suspended task is stopped without local cleanup")
	}
}

func (w *TaskRunner) heartbeat() client.Heartbeat {
	engineName := w.cfg.Engine
	capabilities := []string{"http"}
	if w.downloader != nil {
		engineName = w.downloader.Name()
		capabilities = w.downloader.Capabilities()
	}
	speeds := w.currentTransferSpeeds()
	currentTasks := w.currentTasks()
	maxConcurrentTasks := w.cfg.MaxConcurrentTasks
	if w.isDraining() {
		// No free slots, so the server assigns this downloader nothing new.
		maxConcurrentTasks = max(currentTasks, 1)
	}
	freeDiskBytes, err := system.FreeDiskBytes(w.cfg.DownloadDir)
	if err != nil {
		w.logger.Warn("failed to inspect downloader free disk space", "download_dir", w.cfg.DownloadDir, "error", err)
	}
	return client.Heartbeat{
		Version:            buildinfo.Version(),
		Hostname:           system.DownloaderHostname(),
		Platform:           runtime.GOOS,
		Arch:               runtime.GOARCH,
		Engine:             engineName,
		Capabilities:       capabilities,
		MaxConcurrentTasks: maxConcurrentTasks,
		CurrentTasks:       currentTasks,
		DownloadBps:        speeds.downloadBps,
		UploadBps:          speeds.uploadBps,
		FreeDiskBytes:      freeDiskBytes,
		SocketConnected:    w.hub != nil && w.hub.Connected(),
	}
}

func (w *TaskRunner) currentTasks() int {
	w.mu.Lock()
	defer w.mu.Unlock()
	return len(w.running)
}

func (w *TaskRunner) runningTaskIDs() map[string]struct{} {
	w.mu.Lock()
	defer w.mu.Unlock()
	ids := make(map[string]struct{}, len(w.running))
	for id := range w.running {
		ids[id] = struct{}{}
	}
	return ids
}

// localResultTaskIDs lists tasks whose local completed download may still be
// needed by this downloader, so seed cleanup cannot delete it before retrying
// an upload failure or resuming a paused/suspended upload.
func (w *TaskRunner) localResultTaskIDs(ctx context.Context) (map[string]struct{}, bool) {
	ids := map[string]struct{}{}
	tasks, err := w.api.LocalResultTasks(ctx)
	if err != nil {
		w.logger.Warn("failed to list local-result tasks for seed reconciliation", "error", err)
		return ids, false
	}
	for _, task := range tasks {
		ids[task.ID] = struct{}{}
	}
	return ids, true
}

func (w *TaskRunner) setTaskTransferSpeed(taskID string, speeds transferSpeeds) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if _, exists := w.running[taskID]; !exists {
		return
	}
	w.speeds[taskID] = speeds
}

func (w *TaskRunner) currentTransferSpeeds() transferSpeeds {
	w.mu.Lock()
	defer w.mu.Unlock()
	var total transferSpeeds
	for _, speeds := range w.speeds {
		total.downloadBps += speeds.downloadBps
		total.uploadBps += speeds.uploadBps
	}
	return total
}

func taskErrorMessage(err error) string {
	msg := err.Error()
	if len(msg) <= maxTaskErrorMessageLength {
		return msg
	}
	return msg[:maxTaskErrorMessageLength-3] + "..."
}

func (w *TaskRunner) taskLogger(task client.DownloadTask) *slog.Logger {
	return w.logger.With(
		"task_id", task.ID,
		"source_type", task.SourceType(),
		"name", task.Name(),
		"status", task.State(),
	)
}

func optionalInt64(value *int64) any {
	if value == nil {
		return nil
	}
	return *value
}

func optionalTime(value time.Time) any {
	if value.IsZero() {
		return nil
	}
	return value.Format(time.RFC3339)
}
