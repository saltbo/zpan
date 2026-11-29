package client

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/gorilla/websocket"
)

func TestWakeURL(t *testing.T) {
	for in, want := range map[string]string{
		"https://drive.example.com/": "wss://drive.example.com/api/downloads/downloaders/me/socket",
		"http://localhost:8222":      "ws://localhost:8222/api/downloads/downloaders/me/socket",
		"https://example.com/sub/":   "wss://example.com/sub/api/downloads/downloaders/me/socket",
	} {
		got, err := hubURL(in)
		if err != nil || got != want {
			t.Fatalf("hubURL(%q) = %q, %v; want %q", in, got, err, want)
		}
	}
	if _, err := hubURL("ftp://example.com"); err == nil {
		t.Fatal("expected an unsupported scheme error")
	}
}

func TestDialWakeAuthenticatesWithTheDownloaderToken(t *testing.T) {
	upgrader := websocket.Upgrader{}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != HubSocketPath || r.Header.Get("Authorization") != "Bearer secret" {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		_ = conn.WriteMessage(websocket.TextMessage, []byte("wake"))
		_ = conn.Close()
	}))
	defer server.Close()

	c, err := New(server.URL, "secret")
	if err != nil {
		t.Fatal(err)
	}
	conn, err := c.DialHub(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	_, data, err := conn.ReadMessage()
	if err != nil || string(data) != "wake" {
		t.Fatalf("read %q, %v", data, err)
	}

	bad, _ := New(server.URL, "wrong")
	if _, err := bad.DialHub(context.Background()); err == nil || errors.Is(err, ErrHubUnavailable) {
		t.Fatalf("expected an authentication error, got %v", err)
	}
}

func TestDialWakeReportsAServerWithoutWakeSockets(t *testing.T) {
	for _, status := range []int{http.StatusNotFound, http.StatusNotImplemented, http.StatusUpgradeRequired} {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(status)
		}))
		c, _ := New(server.URL, "secret")
		_, err := c.DialHub(context.Background())
		server.Close()
		if !errors.Is(err, ErrHubUnavailable) {
			t.Fatalf("status %d: expected ErrHubUnavailable, got %v", status, err)
		}
	}
}
