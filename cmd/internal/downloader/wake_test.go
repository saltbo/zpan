package downloader

import (
	"context"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/saltbo/zpan/internal/client"
	"github.com/saltbo/zpan/internal/config"
)

func quietLogger() *slog.Logger { return slog.New(slog.NewTextHandler(io.Discard, nil)) }

func withFastWakeTimings(t *testing.T) {
	t.Helper()
	ping, read, minB, unavailable := wakePingInterval, wakeReadTimeout, wakeMinBackoff, wakeUnavailableRetry
	wakePingInterval, wakeReadTimeout, wakeMinBackoff, wakeUnavailableRetry = 20*time.Millisecond, time.Second, 10*time.Millisecond, time.Hour
	t.Cleanup(func() {
		wakePingInterval, wakeReadTimeout, wakeMinBackoff, wakeUnavailableRetry = ping, read, minB, unavailable
	})
}

func testRunnerConfig(t *testing.T) config.Config {
	return config.Config{Engine: "http", DownloadDir: t.TempDir(), StateDir: t.TempDir(), MaxConcurrentTasks: 1}
}

// runUntilCleanup stops the listener before withFastWakeTimings restores the
// timings it reads.
func runUntilCleanup(t *testing.T, listener *WakeListener) {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		listener.Run(ctx)
		close(done)
	}()
	t.Cleanup(func() {
		cancel()
		<-done
	})
}

func waitSignal(t *testing.T, l *WakeListener) {
	t.Helper()
	select {
	case <-l.Signals():
	case <-time.After(2 * time.Second):
		t.Fatal("expected a poll signal")
	}
}

func waitFor(t *testing.T, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatal("condition not met")
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func TestWakeListenerTurnsRingsIntoPollSignals(t *testing.T) {
	withFastWakeTimings(t)
	rings := make(chan string, 4)
	var pings, connections atomic.Int32
	upgrader := websocket.Upgrader{}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer conn.Close()
		n := connections.Add(1)
		go func() {
			for msg := range rings {
				if msg == "close" {
					_ = conn.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(websocket.CloseNormalClosure, "replaced"), time.Now().Add(time.Second))
					return
				}
				_ = conn.WriteMessage(websocket.TextMessage, []byte(msg))
			}
		}()
		for {
			_, data, err := conn.ReadMessage()
			if err != nil {
				return
			}
			if string(data) == pingMessage {
				pings.Add(1)
			}
			_ = n
		}
	}))
	defer server.Close()
	defer close(rings)

	api, err := client.New(server.URL, "token")
	if err != nil {
		t.Fatal(err)
	}
	listener := NewWakeListener(api.DialWake, quietLogger)
	runUntilCleanup(t, listener)

	// Connecting asks for a poll so the server learns the socket is up.
	waitSignal(t, listener)
	if !listener.Connected() {
		t.Fatal("expected the listener to be connected")
	}

	rings <- "pong"
	rings <- wakeMessage
	waitSignal(t, listener)
	waitFor(t, func() bool { return pings.Load() > 0 })

	// A server-side close asks for a poll, then the listener reconnects.
	rings <- "close"
	waitSignal(t, listener)
	waitFor(t, func() bool { return connections.Load() >= 2 && listener.Connected() })
}

func TestWakeListenerBacksOffWhenTheServerHasNoWakeSocket(t *testing.T) {
	withFastWakeTimings(t)
	var dials atomic.Int32
	listener := NewWakeListener(func(context.Context) (*websocket.Conn, error) {
		dials.Add(1)
		return nil, fmt.Errorf("%w: 404", client.ErrWakeUnavailable)
	}, quietLogger)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		listener.Run(ctx)
		close(done)
	}()
	time.Sleep(100 * time.Millisecond)
	if got := dials.Load(); got != 1 {
		t.Fatalf("expected one dial before the long retry, got %d", got)
	}
	if listener.Connected() {
		t.Fatal("expected the listener to stay disconnected")
	}
	cancel()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("listener did not stop with its context")
	}
}

func TestWakeListenerRetriesTransientDialErrors(t *testing.T) {
	withFastWakeTimings(t)
	var dials atomic.Int32
	listener := NewWakeListener(func(context.Context) (*websocket.Conn, error) {
		dials.Add(1)
		return nil, fmt.Errorf("connection refused")
	}, quietLogger)
	runUntilCleanup(t, listener)
	waitFor(t, func() bool { return dials.Load() >= 3 })
}

func TestTaskRunnerReportsTheWakeSocketInItsHeartbeat(t *testing.T) {
	runner := NewTaskRunnerWithAPI(testRunnerConfig(t), &recordingAPI{})
	if runner.wake != nil {
		t.Fatal("an API without DialWake gets no wake listener")
	}
	if runner.heartbeat().WakeConnected {
		t.Fatal("expected wakeConnected false without a listener")
	}
	runner.wake = NewWakeListener(nil, quietLogger)
	runner.wake.connected.Store(true)
	if !runner.heartbeat().WakeConnected {
		t.Fatal("expected wakeConnected true while the socket is up")
	}

	api, _ := client.New("https://example.com", "token")
	if NewTaskRunnerWithAPI(testRunnerConfig(t), api).wake == nil {
		t.Fatal("the real client gets a wake listener")
	}
}

type countingHeartbeatAPI struct {
	recordingAPI
	heartbeats chan client.Heartbeat
}

func (a *countingHeartbeatAPI) Heartbeat(_ context.Context, hb client.Heartbeat) (client.HeartbeatResult, error) {
	a.heartbeats <- hb
	return client.HeartbeatResult{NextPollAfterSeconds: 3600}, nil
}

func TestTaskRunnerPollsAtOnceWhenRung(t *testing.T) {
	registerHappyPathDownloader(t, "")
	api := &countingHeartbeatAPI{heartbeats: make(chan client.Heartbeat, 4)}
	runner := NewTaskRunnerWithAPI(testRunnerConfig(t), api)
	runner.logger = quietLogger()
	runner.wake = NewWakeListener(func(ctx context.Context) (*websocket.Conn, error) {
		<-ctx.Done()
		return nil, ctx.Err()
	}, quietLogger)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- runner.Run(ctx) }()

	expectHeartbeat := func() {
		t.Helper()
		select {
		case <-api.heartbeats:
		case err := <-done:
			t.Fatalf("runner stopped: %v", err)
		case <-time.After(2 * time.Second):
			t.Fatal("expected a heartbeat")
		}
	}
	expectHeartbeat()
	// The server asked for the next poll in an hour; a ring polls now.
	runner.wake.signal()
	expectHeartbeat()
	cancel()
	if err := <-done; err != nil {
		t.Fatal(err)
	}
}
