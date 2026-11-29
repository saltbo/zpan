package downloader

import (
	"context"
	"encoding/json"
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
	hubPingInterval      = 30 * time.Second
	hubReadTimeout       = 75 * time.Second
	hubMinBackoff        = time.Second
	hubMaxBackoff        = 5 * time.Minute
	hubUnavailableRetry  = 30 * time.Minute
	hubWriteTimeout      = 10 * time.Second
	errHubSocketReplaced = errors.New("hub socket closed by server")
)

type hubDialer interface {
	DialHub(context.Context) (*websocket.Conn, error)
}

var errHubNotConnected = errors.New("hub socket not connected")

// hubMessage is a JSON message from the download hub (ADR 0025); the bare
// text "wake" is the ring.
type hubMessage struct {
	Type   string `json:"type"`
	TaskID string `json:"taskId,omitempty"`
}

// HubSocket keeps the downloader's socket to the download hub open. It turns
// each ring into a poll signal, hands each stream ring to onStream, and sends
// what the downloader reports. While it is connected the heartbeat reports
// socketConnected and the server lets the downloader poll at the idle pace.
type HubSocket struct {
	dial      func(context.Context) (*websocket.Conn, error)
	logger    func() *slog.Logger
	signals   chan struct{}
	connected atomic.Bool
	onStream  func(taskID string)
	writeMu   sync.Mutex
	conn      *websocket.Conn
}

func NewHubSocket(dial func(context.Context) (*websocket.Conn, error), logger func() *slog.Logger) *HubSocket {
	return &HubSocket{dial: dial, logger: logger, signals: make(chan struct{}, 1)}
}

// OnStream sets what a stream ring calls; set it before Run.
func (l *HubSocket) OnStream(fn func(taskID string)) { l.onStream = fn }

// SendJSON writes one message on the open socket.
func (l *HubSocket) SendJSON(value any) error {
	data, err := json.Marshal(value)
	if err != nil {
		return err
	}
	return l.write(data)
}

func (l *HubSocket) write(data []byte) error {
	l.writeMu.Lock()
	defer l.writeMu.Unlock()
	if l.conn == nil {
		return errHubNotConnected
	}
	_ = l.conn.SetWriteDeadline(time.Now().Add(hubWriteTimeout))
	return l.conn.WriteMessage(websocket.TextMessage, data)
}

func (l *HubSocket) setConn(conn *websocket.Conn) {
	l.writeMu.Lock()
	defer l.writeMu.Unlock()
	l.conn = conn
}

// Signals delivers one value per pending poll request; rings that arrive
// before the last one was consumed collapse into it.
func (l *HubSocket) Signals() <-chan struct{} { return l.signals }

func (l *HubSocket) Connected() bool { return l.connected.Load() }

func (l *HubSocket) signal() {
	select {
	case l.signals <- struct{}{}:
	default:
	}
}

func (l *HubSocket) Run(ctx context.Context) {
	backoff := hubMinBackoff
	for ctx.Err() == nil {
		conn, err := l.dial(ctx)
		if err != nil {
			if ctx.Err() != nil {
				return
			}
			wait := backoff
			if errors.Is(err, client.ErrHubUnavailable) {
				l.logger().Info("server has no hub socket; polling only", "retry_in", hubUnavailableRetry.String(), "error", err)
				wait = hubUnavailableRetry
			} else {
				l.logger().Warn("failed to open hub socket", "retry_in", backoff.String(), "error", err)
				backoff = min(backoff*2, hubMaxBackoff)
			}
			if !sleepContext(ctx, wait) {
				return
			}
			continue
		}
		backoff = hubMinBackoff
		l.setConn(conn)
		l.connected.Store(true)
		// Poll now so the server learns the socket is up and relaxes the pace.
		l.signal()
		l.logger().Info("hub socket connected")
		err = l.serve(ctx, conn)
		l.connected.Store(false)
		l.setConn(nil)
		if ctx.Err() != nil {
			return
		}
		// Poll now so the server learns it must not rely on the socket.
		l.signal()
		l.logger().Warn("hub socket disconnected", "error", err)
		if !sleepContext(ctx, hubMinBackoff) {
			return
		}
	}
}

func (l *HubSocket) serve(ctx context.Context, conn *websocket.Conn) error {
	done := make(chan struct{})
	var wg sync.WaitGroup
	defer wg.Wait()
	defer close(done)
	pingInterval, readTimeout := hubPingInterval, hubReadTimeout
	wg.Add(2)
	go func() {
		defer wg.Done()
		select {
		case <-ctx.Done():
			// The downloader is stopping: tell the server so it drops the
			// socket at once instead of waiting for it to time out.
			closing := websocket.FormatCloseMessage(websocket.CloseNormalClosure, "downloader stopping")
			_ = conn.WriteControl(websocket.CloseMessage, closing, time.Now().Add(hubWriteTimeout))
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
				return errHubSocketReplaced
			}
			return err
		}
		l.handle(data)
	}
}

func (l *HubSocket) handle(data []byte) {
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
