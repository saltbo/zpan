package downloader

import (
	"context"
	"log/slog"
	"maps"
	"slices"
	"sync"
	"time"

	"github.com/saltbo/zpan/internal/client"
)

// Progress reports (ADR 0025). The engines measure progress every second. On a
// server with a download hub the latest measurement of each task goes over
// the downloader's socket every liveProgressInterval, batched, and the hub
// decides when it is worth saving. Without one, each task's progress goes
// over HTTP at most every httpProgressInterval, since every such report is a
// Worker request and a database write. Status changes never go through here:
// they are sent over HTTP when they happen.
var (
	liveProgressInterval = 2 * time.Second
	httpProgressInterval = 10 * time.Second
)

const (
	progressKindDownload = "download"
	progressKindUpload   = "upload"
	// The most reports one message carries, as the hub accepts.
	maxReportsPerMessage = 100
)

type progressReport struct {
	TaskID   string                            `json:"taskId"`
	Kind     string                            `json:"kind"`
	Progress *client.DownloadTaskProgressPatch `json:"progress"`
	Runtime  *client.DownloadTaskRuntime       `json:"runtime,omitempty"`
}

type progressMessage struct {
	Type    string           `json:"type"`
	Reports []progressReport `json:"reports"`
}

// progressChannel is the part of the hub socket the reporter uses.
type progressChannel interface {
	ProgressReady() bool
	SendJSON(any) error
}

type progressReporter struct {
	api     apiClient
	channel progressChannel
	now     func() time.Time

	mu       sync.Mutex
	pending  map[string]progressReport
	lastHTTP map[string]time.Time
}

func newProgressReporter(api apiClient, channel progressChannel) *progressReporter {
	return &progressReporter{
		api:      api,
		channel:  channel,
		now:      time.Now,
		pending:  map[string]progressReport{},
		lastHTTP: map[string]time.Time{},
	}
}

// Report records the task's latest progress. Over the socket it is sent with
// the next batch; over HTTP it is sent now, unless the task's last HTTP report
// is more recent than httpProgressInterval.
func (r *progressReporter) Report(ctx context.Context, taskID, kind string, progress *client.DownloadTaskProgressPatch, runtime *client.DownloadTaskRuntime) error {
	if r.channel != nil && r.channel.ProgressReady() {
		r.mu.Lock()
		r.pending[taskID] = progressReport{TaskID: taskID, Kind: kind, Progress: progress, Runtime: runtime}
		r.mu.Unlock()
		return nil
	}
	now := r.now()
	r.mu.Lock()
	if last, ok := r.lastHTTP[taskID]; ok && now.Sub(last) < httpProgressInterval {
		r.mu.Unlock()
		return nil
	}
	r.lastHTTP[taskID] = now
	r.mu.Unlock()
	return callAPI(ctx, nil, "report task progress", func(ctx context.Context) error {
		_, err := r.api.UpdateTask(ctx, taskID, client.TaskPatch{Progress: progress, Runtime: runtime})
		return err
	})
}

// Forget drops what the task still has queued, once it moved to a new stage
// or ended, so a stale report is not sent after it.
func (r *progressReporter) Forget(taskID string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	delete(r.pending, taskID)
	delete(r.lastHTTP, taskID)
}

// Run sends the queued reports every liveProgressInterval until ctx ends.
func (r *progressReporter) Run(ctx context.Context, logger func() *slog.Logger) {
	ticker := time.NewTicker(liveProgressInterval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			if err := r.Flush(); err != nil {
				logger().Debug("failed to send progress over the hub socket", "error", err)
			}
		}
	}
}

// Flush sends the queued reports in batches. Reports that cannot be sent are
// dropped: each task reports again within a second, over HTTP once the
// socket is gone.
func (r *progressReporter) Flush() error {
	r.mu.Lock()
	if len(r.pending) == 0 {
		r.mu.Unlock()
		return nil
	}
	reports := slices.Collect(maps.Values(r.pending))
	clear(r.pending)
	r.mu.Unlock()
	if r.channel == nil {
		return nil
	}
	slices.SortFunc(reports, func(a, b progressReport) int {
		switch {
		case a.TaskID < b.TaskID:
			return -1
		case a.TaskID > b.TaskID:
			return 1
		}
		return 0
	})
	for batch := range slices.Chunk(reports, maxReportsPerMessage) {
		if err := r.channel.SendJSON(progressMessage{Type: "progress", Reports: batch}); err != nil {
			return err
		}
	}
	return nil
}
