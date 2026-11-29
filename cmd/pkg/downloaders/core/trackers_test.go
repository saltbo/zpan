package core

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/saltbo/zpan/internal/downloader"
)

func TestFetchBTTrackers(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(" udp://tracker.example:1337/announce \n\nhttp://tracker.example/announce\n"))
	}))
	defer server.Close()

	trackers, err := fetchBTTrackers(context.Background(), server.Client(), server.URL)
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(trackers, []string{"udp://tracker.example:1337/announce", "http://tracker.example/announce"}) {
		t.Fatalf("unexpected trackers: %q", trackers)
	}
}

func TestFetchBTTrackersReturnsErrors(t *testing.T) {
	t.Run("status", func(t *testing.T) {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			http.Error(w, "nope", http.StatusBadGateway)
		}))
		defer server.Close()

		_, err := fetchBTTrackers(context.Background(), server.Client(), server.URL)
		if err == nil || !strings.Contains(err.Error(), "502") {
			t.Fatalf("expected status error, got %v", err)
		}
	})

	t.Run("empty", func(t *testing.T) {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {}))
		defer server.Close()

		_, err := fetchBTTrackers(context.Background(), server.Client(), server.URL)
		if err == nil || !strings.Contains(err.Error(), "empty") {
			t.Fatalf("expected empty response error, got %v", err)
		}
	})

	t.Run("request", func(t *testing.T) {
		if _, err := fetchBTTrackers(context.Background(), http.DefaultClient, "://bad"); err == nil {
			t.Fatal("expected request error")
		}
	})
}

func TestParseBTTrackers(t *testing.T) {
	got := ParseBTTrackers(" udp://one/announce,\n udp://two/announce\r\n# comment\nudp://one/announce\n\nudp://three/announce ")
	want := []string{"udp://one/announce", "udp://two/announce", "udp://three/announce"}
	if !slices.Equal(got, want) {
		t.Fatalf("expected %q, got %q", want, got)
	}
}

func TestBTTrackersFormats(t *testing.T) {
	list := []string{"udp://one/announce", "udp://two/announce"}
	if got := BTTrackersForQBittorrent(list); got != "udp://one/announce|udp://two/announce" {
		t.Fatalf("unexpected qBittorrent trackers %q", got)
	}
	if got := BTTrackersForAria2(list); got != "udp://one/announce,udp://two/announce" {
		t.Fatalf("unexpected aria2 trackers %q", got)
	}
}

// [spec: download-tasks/fixed-tracker-list]
func TestTrackerSourceUsesListWithoutFetch(t *testing.T) {
	got := TrackerSource{List: " udp://configured.example:1337/announce \n udp://two/announce", URL: "http://127.0.0.1:1/unused"}.Trackers()
	if !slices.Equal(got, []string{"udp://configured.example:1337/announce", "udp://two/announce"}) {
		t.Fatalf("unexpected configured trackers: %q", got)
	}
}

func TestTrackerSourceWithoutURLUsesBundledList(t *testing.T) {
	if got := (TrackerSource{}).Trackers(); !slices.Equal(got, defaultBTTrackers) {
		t.Fatalf("expected bundled trackers, got %q", got)
	}
}

// stubTrackerClock makes the list cache use a clock the test moves.
func stubTrackerClock(t *testing.T) *time.Time {
	t.Helper()
	now := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	previous := btTrackerNow
	btTrackerNow = func() time.Time { return now }
	t.Cleanup(func() { btTrackerNow = previous })
	return &now
}

func waitForTrackers(t *testing.T, source TrackerSource, want []string) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for {
		got := source.Trackers()
		if slices.Equal(got, want) {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("expected %q, got %q", want, got)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// [spec: download-tasks/shared-tracker-list]
func TestTrackerSourceFetchesAndRefreshesList(t *testing.T) {
	now := stubTrackerClock(t)
	var requests atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := requests.Add(1)
		_, _ = fmt.Fprintf(w, "udp://tracker-%d/announce\n\nudp://shared/announce\n", n)
	}))
	defer server.Close()
	source := TrackerSource{URL: server.URL}

	if got := source.Trackers(); !slices.Equal(got, []string{"udp://tracker-1/announce", "udp://shared/announce"}) {
		t.Fatalf("unexpected first list %q", got)
	}
	_ = source.Trackers()
	if requests.Load() != 1 {
		t.Fatalf("expected the fresh list to be reused, got %d requests", requests.Load())
	}

	*now = now.Add(btTrackerRefreshInterval)
	waitForTrackers(t, source, []string{"udp://tracker-2/announce", "udp://shared/announce"})
}

// [spec: download-tasks/shared-tracker-list]
func TestTrackerSourceKeepsListWhenRefreshFails(t *testing.T) {
	now := stubTrackerClock(t)
	var fail atomic.Bool
	var requests atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		if fail.Load() {
			http.Error(w, "down", http.StatusServiceUnavailable)
			return
		}
		_, _ = w.Write([]byte("udp://kept/announce\n"))
	}))
	defer server.Close()
	source := TrackerSource{URL: server.URL}

	if got := source.Trackers(); !slices.Equal(got, []string{"udp://kept/announce"}) {
		t.Fatalf("unexpected list %q", got)
	}
	fail.Store(true)
	*now = now.Add(btTrackerRefreshInterval)
	_ = source.Trackers()
	deadline := time.Now().Add(5 * time.Second)
	for requests.Load() < 2 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	waitForTrackers(t, source, []string{"udp://kept/announce"})
	if requests.Load() != 2 {
		t.Fatalf("expected one failed refresh, got %d requests", requests.Load())
	}
}

// [spec: download-tasks/shared-tracker-list]
func TestTrackerSourceFallsBackToBundledListAndRetries(t *testing.T) {
	now := stubTrackerClock(t)
	var requests atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if requests.Add(1) == 1 {
			http.Error(w, "down", http.StatusServiceUnavailable)
			return
		}
		_, _ = w.Write([]byte("udp://recovered/announce\n"))
	}))
	defer server.Close()
	source := TrackerSource{URL: server.URL}

	if got := source.Trackers(); !slices.Equal(got, defaultBTTrackers) {
		t.Fatalf("expected bundled fallback, got %q", got)
	}
	_ = source.Trackers()
	if requests.Load() != 1 {
		t.Fatalf("expected no retry before the retry interval, got %d requests", requests.Load())
	}
	*now = now.Add(btTrackerRetryInterval)
	waitForTrackers(t, source, []string{"udp://recovered/announce"})
}

func TestTrackerSourceFetchesOnceForConcurrentCallers(t *testing.T) {
	stubTrackerClock(t)
	var requests atomic.Int32
	release := make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		<-release
		_, _ = w.Write([]byte("udp://once/announce\n"))
	}))
	defer server.Close()
	source := TrackerSource{URL: server.URL}

	var wg sync.WaitGroup
	results := make([][]string, 8)
	for i := range results {
		wg.Go(func() { results[i] = source.Trackers() })
	}
	time.Sleep(50 * time.Millisecond)
	close(release)
	wg.Wait()
	for _, got := range results {
		if !slices.Equal(got, []string{"udp://once/announce"}) {
			t.Fatalf("unexpected list %q", got)
		}
	}
	if requests.Load() != 1 {
		t.Fatalf("expected one fetch, got %d", requests.Load())
	}
}

func TestDefaultBTTrackersReturnsCopy(t *testing.T) {
	got := DefaultBTTrackers()
	if !slices.Contains(got, "udp://tracker.opentrackr.org:1337/announce") {
		t.Fatalf("expected bundled tracker list, got %q", got)
	}
	got[0] = "changed"
	if defaultBTTrackers[0] == "changed" {
		t.Fatal("expected a copy of the bundled list")
	}
}

type regionResolver struct{}

func (regionResolver) LookupPeerRegion(ip string) (string, string) {
	if ip == "203.0.113.10" {
		return "US", "CA"
	}
	return "", ""
}

func TestApplyPeerRegion(t *testing.T) {
	ApplyPeerRegion(nil, "203.0.113.10", "", regionResolver{})

	peer := downloader.Peer{}
	ApplyPeerRegion(&peer, "203.0.113.10", "", regionResolver{})
	if peer.CountryCode != "US" || peer.RegionCode != "CA" {
		t.Fatalf("expected resolver region, got %#v", peer)
	}
	peer = downloader.Peer{}
	ApplyPeerRegion(&peer, "198.51.100.10", "JP", regionResolver{})
	if peer.CountryCode != "JP" || peer.RegionCode != "" {
		t.Fatalf("expected fallback country, got %#v", peer)
	}
}
