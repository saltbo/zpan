package downloader

import (
	"context"
	"encoding/json"
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/saltbo/zpan/internal/client"
)

// [spec: download-tasks/progress-pacing]

type fakeProgressChannel struct {
	mu       sync.Mutex
	ready    bool
	sent     []progressMessage
	failWith error
}

func (c *fakeProgressChannel) ProgressReady() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.ready
}

func (c *fakeProgressChannel) SendJSON(value any) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.failWith != nil {
		return c.failWith
	}
	c.sent = append(c.sent, value.(progressMessage))
	return nil
}

type progressAPI struct {
	recordingAPI
	mu      sync.Mutex
	patches []client.TaskPatch
}

func (a *progressAPI) UpdateTask(_ context.Context, id string, patch client.TaskPatch) (client.DownloadTask, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.patches = append(a.patches, patch)
	return client.DownloadTask{ID: id}, nil
}

func downloadPatch(bytes int64) *client.DownloadTaskProgressPatch {
	total := int64(100)
	return downloadProgressPatch(bytes, &total, 10)
}

func TestProgressReporterBatchesTheLatestReportOfEachTaskOverTheSocket(t *testing.T) {
	api := &progressAPI{}
	channel := &fakeProgressChannel{ready: true}
	reporter := newProgressReporter(api, channel)
	ctx := context.Background()

	for _, bytes := range []int64{10, 20, 30} {
		if err := reporter.Report(ctx, "task-b", progressKindDownload, downloadPatch(bytes), &client.DownloadTaskRuntime{Phase: "downloading"}); err != nil {
			t.Fatal(err)
		}
	}
	if err := reporter.Report(ctx, "task-a", progressKindUpload, uploadProgressPatch(5, 50, 1), nil); err != nil {
		t.Fatal(err)
	}
	if err := reporter.Flush(); err != nil {
		t.Fatal(err)
	}
	if len(api.patches) != 0 {
		t.Fatalf("expected no HTTP reports while the socket takes progress, got %d", len(api.patches))
	}
	if len(channel.sent) != 1 {
		t.Fatalf("expected one batched message, got %d", len(channel.sent))
	}
	message := channel.sent[0]
	if message.Type != "progress" || len(message.Reports) != 2 {
		t.Fatalf("unexpected message %+v", message)
	}
	if message.Reports[0].TaskID != "task-a" || message.Reports[0].Kind != progressKindUpload {
		t.Fatalf("unexpected first report %+v", message.Reports[0])
	}
	if got := message.Reports[1]; got.TaskID != "task-b" || got.Kind != progressKindDownload || got.Progress.Download.Bytes != 30 {
		t.Fatalf("expected only the latest report of task-b, got %+v", got)
	}
	data, err := json.Marshal(message)
	if err != nil {
		t.Fatal(err)
	}
	var wire map[string]any
	if err := json.Unmarshal(data, &wire); err != nil {
		t.Fatal(err)
	}
	report := wire["reports"].([]any)[1].(map[string]any)
	if report["taskId"] != "task-b" || report["kind"] != "download" || report["progress"] == nil || report["runtime"] == nil {
		t.Fatalf("unexpected wire shape %s", data)
	}

	// Nothing queued: nothing sent.
	if err := reporter.Flush(); err != nil || len(channel.sent) != 1 {
		t.Fatalf("expected an empty flush to send nothing, got %d messages, err %v", len(channel.sent), err)
	}
}

func TestProgressReporterSplitsLargeBatches(t *testing.T) {
	channel := &fakeProgressChannel{ready: true}
	reporter := newProgressReporter(&progressAPI{}, channel)
	for i := range maxReportsPerMessage + 1 {
		_ = reporter.Report(context.Background(), string(rune('a'+i%26))+time.Duration(i).String(), progressKindDownload, downloadPatch(1), nil)
	}
	if err := reporter.Flush(); err != nil {
		t.Fatal(err)
	}
	if len(channel.sent) != 2 || len(channel.sent[0].Reports) != maxReportsPerMessage || len(channel.sent[1].Reports) != 1 {
		t.Fatalf("unexpected batches %d", len(channel.sent))
	}
}

func TestProgressReporterThrottlesHTTPReportsWithoutTheSocket(t *testing.T) {
	api := &progressAPI{}
	channel := &fakeProgressChannel{ready: false}
	reporter := newProgressReporter(api, channel)
	now := time.Unix(1000, 0)
	reporter.now = func() time.Time { return now }
	ctx := context.Background()

	report := func(bytes int64) {
		t.Helper()
		if err := reporter.Report(ctx, "task", progressKindDownload, downloadPatch(bytes), nil); err != nil {
			t.Fatal(err)
		}
	}
	report(10)
	now = now.Add(httpProgressInterval - time.Second)
	report(20)
	if len(api.patches) != 1 || api.patches[0].Progress.Download.Bytes != 10 || api.patches[0].Status != "" {
		t.Fatalf("expected one HTTP report without a status, got %+v", api.patches)
	}
	now = now.Add(time.Second)
	report(30)
	if len(api.patches) != 2 || api.patches[1].Progress.Download.Bytes != 30 {
		t.Fatalf("expected a second report after the interval, got %+v", api.patches)
	}
	// A new stage reports at once.
	reporter.Forget("task")
	report(40)
	if len(api.patches) != 3 {
		t.Fatalf("expected a report at once after Forget, got %d", len(api.patches))
	}
	// A reporter without a socket at all reports over HTTP too.
	plain := newProgressReporter(api, nil)
	if err := plain.Report(ctx, "other", progressKindUpload, uploadProgressPatch(1, 2, 0), nil); err != nil || len(api.patches) != 4 {
		t.Fatalf("expected an HTTP report without a socket, got %d, err %v", len(api.patches), err)
	}
	if err := plain.Flush(); err != nil {
		t.Fatal(err)
	}
}

func TestProgressReporterDropsWhatItCouldNotSendOrNoLongerNeeds(t *testing.T) {
	channel := &fakeProgressChannel{ready: true, failWith: errors.New("closed")}
	reporter := newProgressReporter(&progressAPI{}, channel)
	_ = reporter.Report(context.Background(), "task", progressKindDownload, downloadPatch(1), nil)
	if err := reporter.Flush(); err == nil {
		t.Fatal("expected the send error")
	}
	channel.failWith = nil
	if err := reporter.Flush(); err != nil || len(channel.sent) != 0 {
		t.Fatalf("expected a failed batch to be dropped, sent %d", len(channel.sent))
	}

	_ = reporter.Report(context.Background(), "task", progressKindDownload, downloadPatch(2), nil)
	reporter.Forget("task")
	if err := reporter.Flush(); err != nil || len(channel.sent) != 0 {
		t.Fatalf("expected a forgotten report not to be sent, sent %d", len(channel.sent))
	}
}

func TestProgressReporterFlushesOnItsInterval(t *testing.T) {
	previous := liveProgressInterval
	liveProgressInterval = 10 * time.Millisecond
	t.Cleanup(func() { liveProgressInterval = previous })
	channel := &fakeProgressChannel{ready: true}
	reporter := newProgressReporter(&progressAPI{}, channel)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		reporter.Run(ctx, quietLogger)
		close(done)
	}()
	_ = reporter.Report(ctx, "task", progressKindDownload, downloadPatch(1), nil)
	waitFor(t, func() bool {
		channel.mu.Lock()
		defer channel.mu.Unlock()
		return len(channel.sent) == 1
	})
	channel.mu.Lock()
	channel.failWith = errors.New("closed")
	channel.mu.Unlock()
	_ = reporter.Report(ctx, "task", progressKindDownload, downloadPatch(2), nil)
	time.Sleep(30 * time.Millisecond)
	cancel()
	<-done
}
