package client

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/gorilla/websocket"
)

// WakePath is the downloader's wake socket: the server sends "wake" on it when
// work for this downloader arrives, so an idle downloader can poll slowly.
const WakePath = "/api/downloads/downloaders/me/wake-socket"

// ErrWakeUnavailable means the server has no wake sockets (a runtime other
// than Cloudflare Workers, or an older server); the downloader keeps polling.
var ErrWakeUnavailable = errors.New("wake socket unavailable")

func (c *Client) DialWake(ctx context.Context) (*websocket.Conn, error) {
	target, err := wakeURL(c.baseURL)
	if err != nil {
		return nil, err
	}
	dialer := websocket.Dialer{Proxy: http.ProxyFromEnvironment, HandshakeTimeout: 30 * time.Second}
	conn, res, err := dialer.DialContext(ctx, target, http.Header{"Authorization": {"Bearer " + c.token}})
	if err != nil {
		if res != nil {
			defer res.Body.Close()
			switch res.StatusCode {
			case http.StatusNotFound, http.StatusMethodNotAllowed, http.StatusUpgradeRequired, http.StatusNotImplemented:
				return nil, fmt.Errorf("%w: GET %s returned %d", ErrWakeUnavailable, WakePath, res.StatusCode)
			}
			return nil, fmt.Errorf("GET %s returned %d: %w", WakePath, res.StatusCode, err)
		}
		return nil, err
	}
	return conn, nil
}

func wakeURL(baseURL string) (string, error) {
	u, err := url.Parse(strings.TrimRight(baseURL, "/") + WakePath)
	if err != nil {
		return "", err
	}
	switch u.Scheme {
	case "https":
		u.Scheme = "wss"
	case "http":
		u.Scheme = "ws"
	default:
		return "", fmt.Errorf("unsupported server url scheme %q", u.Scheme)
	}
	return u.String(), nil
}
