package downloader

import (
	"context"
	"errors"
	"log/slog"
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

// WakeListener keeps the downloader's wake socket open and turns each ring
// into a poll signal. While it is connected the heartbeat reports
// wakeConnected and the server lets the downloader poll at the idle pace.
type WakeListener struct {
	dial      func(context.Context) (*websocket.Conn, error)
	logger    func() *slog.Logger
	signals   chan struct{}
	connected atomic.Bool
}

func NewWakeListener(dial func(context.Context) (*websocket.Conn, error), logger func() *slog.Logger) *WakeListener {
	return &WakeListener{dial: dial, logger: logger, signals: make(chan struct{}, 1)}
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
		l.connected.Store(true)
		// Poll now so the server learns the socket is up and relaxes the pace.
		l.signal()
		l.logger().Info("wake socket connected")
		err = l.serve(ctx, conn)
		l.connected.Store(false)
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
				_ = conn.SetWriteDeadline(time.Now().Add(wakeWriteTimeout))
				if err := conn.WriteMessage(websocket.TextMessage, []byte(pingMessage)); err != nil {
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
		if string(data) == wakeMessage {
			l.logger().Debug("woken by server")
			l.signal()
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
