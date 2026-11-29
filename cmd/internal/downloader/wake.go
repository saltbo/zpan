package downloader

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"slices"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gorilla/websocket"
	"github.com/saltbo/zpan/internal/client"
)

const (
	wakeMessage = "wake"
	pingMessage = "ping"
)

// The server answers "ping" without waking its Durable Object, so keepalives
// cost almost nothing; they keep idle proxies from dropping the socket and let
// the downloader notice a dead connection.
var (
	wakePingInterval      = 30 * time.Second
	wakeReadTimeout       = 75 * time.Second
	wakeMinBackoff        = time.Second
	wakeMaxBackoff        = 5 * time.Minute
	wakeUnavailableRetry  = 30 * time.Minute
	wakeWriteTimeout      = 10 * time.Second
	errWakeSocketReplaced = errors.New("wake socket closed by server")
)

type wakeDialer interface {
	DialWake(context.Context) (*websocket.Conn, error)
}

var errWakeNotConnected = errors.New("wake socket not connected")

// hubMessage is a JSON message from the download hub (ADR 0025). The bare text
// "wake" predates these and is still the ring.
type hubMessage struct {
	Type     string   `json:"type"`
	Features []string `json:"features,omitempty"`
	TaskID   string   `json:"taskId,omitempty"`
}

// WakeListener keeps the downloader's socket to the download hub open. It turns
// each ring into a poll signal, hands each stream ring to onStream, and sends
// what the downloader reports. While it is connected the heartbeat reports
// wakeConnected and the server lets the downloader poll at the idle pace.
type WakeListener struct {
	dial      func(context.Context) (*websocket.Conn, error)
	logger    func() *slog.Logger
	signals   chan struct{}
	connected atomic.Bool
	// What the hub's hello offered on the current socket; a server without a
	// hub sends none, and the downloader then reports over HTTP.
	progress atomic.Bool
	stream   atomic.Bool
	onStream func(taskID string)
	writeMu  sync.Mutex
	conn     *websocket.Conn
}

func NewWakeListener(dial func(context.Context) (*websocket.Conn, error), logger func() *slog.Logger) *WakeListener {
	return &WakeListener{dial: dial, logger: logger, signals: make(chan struct{}, 1)}
}

// OnStream sets what a stream ring calls; set it before Run.
func (l *WakeListener) OnStream(fn func(taskID string)) { l.onStream = fn }

// ProgressReady is whether the hub takes progress on the open socket.
func (l *WakeListener) ProgressReady() bool { return l.connected.Load() && l.progress.Load() }

// StreamReady is whether the hub rings this downloader when a player waits for
// a piece, so streaming need not poll while nobody plays.
func (l *WakeListener) StreamReady() bool { return l.connected.Load() && l.stream.Load() }

// SendJSON writes one message on the open socket.
func (l *WakeListener) SendJSON(value any) error {
	data, err := json.Marshal(value)
	if err != nil {
		return err
	}
	return l.write(data)
}

func (l *WakeListener) write(data []byte) error {
	l.writeMu.Lock()
	defer l.writeMu.Unlock()
	if l.conn == nil {
		return errWakeNotConnected
	}
	_ = l.conn.SetWriteDeadline(time.Now().Add(wakeWriteTimeout))
	return l.conn.WriteMessage(websocket.TextMessage, data)
}

func (l *WakeListener) setConn(conn *websocket.Conn) {
	l.writeMu.Lock()
	defer l.writeMu.Unlock()
	l.conn = conn
}

// Signals delivers one value per pending poll request; rings that arrive
// before the last one was consumed collapse into it.
func (l *WakeListener) Signals() <-chan struct{} { return l.signals }

func (l *WakeListener) Connected() bool { return l.connected.Load() }

func (l *WakeListener) signal() {
	select {
	case l.signals <- struct{}{}:
	default:
	}
}

func (l *WakeListener) Run(ctx context.Context) {
	backoff := wakeMinBackoff
	for ctx.Err() == nil {
		conn, err := l.dial(ctx)
		if err != nil {
			if ctx.Err() != nil {
				return
			}
			wait := backoff
			if errors.Is(err, client.ErrWakeUnavailable) {
				l.logger().Info("server has no wake socket; polling only", "retry_in", wakeUnavailableRetry.String(), "error", err)
				wait = wakeUnavailableRetry
			} else {
				l.logger().Warn("failed to open wake socket", "retry_in", backoff.String(), "error", err)
				backoff = min(backoff*2, wakeMaxBackoff)
			}
			if !sleepContext(ctx, wait) {
				return
			}
			continue
		}
		backoff = wakeMinBackoff
		l.setConn(conn)
		l.connected.Store(true)
		// Poll now so the server learns the socket is up and relaxes the pace.
		l.signal()
		l.logger().Info("wake socket connected")
		err = l.serve(ctx, conn)
		l.connected.Store(false)
		l.progress.Store(false)
		l.stream.Store(false)
		l.setConn(nil)
		if ctx.Err() != nil {
			return
		}
		// Poll now so the server learns it must not rely on the socket.
		l.signal()
		l.logger().Warn("wake socket disconnected", "error", err)
		if !sleepContext(ctx, wakeMinBackoff) {
			return
		}
	}
}

func (l *WakeListener) serve(ctx context.Context, conn *websocket.Conn) error {
	done := make(chan struct{})
	var wg sync.WaitGroup
	defer wg.Wait()
	defer close(done)
	pingInterval, readTimeout := wakePingInterval, wakeReadTimeout
	wg.Add(2)
	go func() {
		defer wg.Done()
		select {
		case <-ctx.Done():
			// The downloader is stopping: tell the server so it drops the
			// socket at once instead of waiting for it to time out.
			closing := websocket.FormatCloseMessage(websocket.CloseNormalClosure, "downloader stopping")
			_ = conn.WriteControl(websocket.CloseMessage, closing, time.Now().Add(wakeWriteTimeout))
		case <-done:
		}
		_ = conn.Close()
	}()
	go func() {
		defer wg.Done()
		ticker := time.NewTicker(pingInterval)
		defer ticker.Stop()
		for {
			select {
			case <-done:
				return
			case <-ticker.C:
				if err := l.write([]byte(pingMessage)); err != nil {
					_ = conn.Close()
					return
				}
			}
		}
	}()
	for {
		if err := conn.SetReadDeadline(time.Now().Add(readTimeout)); err != nil {
			return err
		}
		_, data, err := conn.ReadMessage()
		if err != nil {
			if websocket.IsCloseError(err, websocket.CloseNormalClosure) {
				return errWakeSocketReplaced
			}
			return err
		}
		l.handle(data)
	}
}

func (l *WakeListener) handle(data []byte) {
	switch string(data) {
	case wakeMessage:
		l.logger().Debug("woken by server")
		l.signal()
		return
	case "pong":
		return
	}
	var message hubMessage
	if err := json.Unmarshal(data, &message); err != nil {
		return
	}
	switch message.Type {
	case "hello":
		l.progress.Store(slices.Contains(message.Features, "progress"))
		l.stream.Store(slices.Contains(message.Features, "stream"))
		l.logger().Info("download hub ready", "features", message.Features)
	case "stream":
		if message.TaskID != "" && l.onStream != nil {
			l.logger().Debug("a player waits for a piece", "task_id", message.TaskID)
			l.onStream(message.TaskID)
		}
	}
}

func sleepContext(ctx context.Context, d time.Duration) bool {
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-timer.C:
		return true
	}
}
