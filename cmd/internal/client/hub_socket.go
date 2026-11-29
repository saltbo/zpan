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

// HubSocketPath is the downloader's socket to the download hub (ADR 0025): the
// server rings the downloader there, and the downloader reports progress on it.
const HubSocketPath = "/api/downloads/downloaders/me/socket"

// ErrHubUnavailable means the server has no download hub: a runtime other than
// Cloudflare Workers, or a released server older than the hub. The downloader
// then polls and reports progress over HTTP.
var ErrHubUnavailable = errors.New("hub socket unavailable")

func (c *Client) DialHub(ctx context.Context) (*websocket.Conn, error) {
	target, err := hubURL(c.baseURL)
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
				return nil, fmt.Errorf("%w: GET %s returned %d", ErrHubUnavailable, HubSocketPath, res.StatusCode)
			}
			return nil, fmt.Errorf("GET %s returned %d: %w", HubSocketPath, res.StatusCode, err)
		}
		return nil, err
	}
	return conn, nil
}

func hubURL(baseURL string) (string, error) {
	u, err := url.Parse(strings.TrimRight(baseURL, "/") + HubSocketPath)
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
