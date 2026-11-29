package core

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"sync"
	"time"
)

var defaultBTTrackers = []string{
	"udp://tracker.opentrackr.org:1337/announce",
	"udp://open.demonii.com:1337/announce",
	"udp://open.stealth.si:80/announce",
	"udp://tracker.torrent.eu.org:451/announce",
	"udp://exodus.desync.com:6969/announce",
	"udp://tracker.openbittorrent.com:6969/announce",
	"udp://opentracker.i2p.rocks:6969/announce",
	"udp://tracker.dler.org:6969/announce",
	"http://tracker.openbittorrent.com:80/announce",
	"udp://tracker.moeking.me:6969/announce",
}

var (
	// btTrackerRefreshInterval is how long a fetched list is used before it is
	// fetched again; btTrackerRetryInterval is how long after a failed fetch.
	btTrackerRefreshInterval = 12 * time.Hour
	btTrackerRetryInterval   = 5 * time.Minute
	btTrackerFetchTimeout    = 10 * time.Second
	btTrackerHTTPClient      = http.DefaultClient
	btTrackerNow             = time.Now
)

// TrackerSource is where the engines take the trackers they add to every
// torrent: List, trackers separated by commas or new lines, when it holds any;
// otherwise the list URL serves, or the bundled list when URL is empty or
// cannot be fetched.
type TrackerSource struct {
	List string
	URL  string
}

// Trackers is the source's current tracker list. A fetched list is fetched
// again in the background once it is older than the refresh interval; until
// then, and when that fetch fails, the list fetched last stays in use.
func (s TrackerSource) Trackers() []string {
	if list := ParseBTTrackers(s.List); len(list) > 0 {
		return list
	}
	url := strings.TrimSpace(s.URL)
	if url == "" {
		return DefaultBTTrackers()
	}
	return trackerLists.entry(url).trackers()
}

// ParseBTTrackers splits a tracker list on commas and new lines, dropping
// blank lines, # comments and repeats.
func ParseBTTrackers(list string) []string {
	parts := strings.FieldsFunc(list, func(r rune) bool {
		return r == ',' || r == '\n' || r == '\r'
	})
	out := make([]string, 0, len(parts))
	seen := map[string]bool{}
	for _, part := range parts {
		tracker := strings.TrimSpace(part)
		if tracker == "" || strings.HasPrefix(tracker, "#") || seen[tracker] {
			continue
		}
		seen[tracker] = true
		out = append(out, tracker)
	}
	return out
}

func DefaultBTTrackers() []string {
	return append([]string(nil), defaultBTTrackers...)
}

// BTTrackersForAria2 is the list as aria2's --bt-tracker takes it.
func BTTrackersForAria2(trackers []string) string {
	return strings.Join(trackers, ",")
}

// BTTrackersForQBittorrent is the list as qBittorrent's add API takes it.
func BTTrackersForQBittorrent(trackers []string) string {
	return strings.Join(trackers, "|")
}

type trackerListCache struct {
	mu      sync.Mutex
	entries map[string]*trackerList
}

var trackerLists = &trackerListCache{entries: map[string]*trackerList{}}

func (c *trackerListCache) entry(url string) *trackerList {
	c.mu.Lock()
	defer c.mu.Unlock()
	entry := c.entries[url]
	if entry == nil {
		entry = &trackerList{url: url}
		c.entries[url] = entry
	}
	return entry
}

// trackerList is one list URL's fetched trackers.
type trackerList struct {
	url string
	// fetch serializes the first fetch, so callers wait for it rather than
	// fetching the list at once.
	fetch sync.Mutex

	mu         sync.Mutex
	list       []string
	fetched    bool
	nextFetch  time.Time
	refreshing bool
}

func (l *trackerList) trackers() []string {
	l.mu.Lock()
	if l.fetched {
		list := l.list
		if !l.refreshing && !btTrackerNow().Before(l.nextFetch) {
			l.refreshing = true
			go l.refresh()
		}
		l.mu.Unlock()
		return listOrDefault(list)
	}
	l.mu.Unlock()

	l.fetch.Lock()
	defer l.fetch.Unlock()
	l.mu.Lock()
	first := !l.fetched
	if first {
		l.refreshing = true
	}
	l.mu.Unlock()
	if first {
		l.refresh()
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	return listOrDefault(l.list)
}

func (l *trackerList) refresh() {
	ctx, cancel := context.WithTimeout(context.Background(), btTrackerFetchTimeout)
	defer cancel()
	list, err := fetchBTTrackers(ctx, btTrackerHTTPClient, l.url)
	l.mu.Lock()
	defer l.mu.Unlock()
	l.fetched = true
	l.refreshing = false
	if err != nil {
		slog.Warn("fetch bt trackers failed", "url", l.url, "err", err, "kept", len(l.list), "bundled_fallback", len(l.list) == 0)
		l.nextFetch = btTrackerNow().Add(btTrackerRetryInterval)
		return
	}
	l.list = list
	l.nextFetch = btTrackerNow().Add(btTrackerRefreshInterval)
}

func listOrDefault(list []string) []string {
	if len(list) == 0 {
		return DefaultBTTrackers()
	}
	return append([]string(nil), list...)
}

func fetchBTTrackers(ctx context.Context, client *http.Client, url string) ([]string, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return nil, err
	}
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("unexpected status %s", resp.Status)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return nil, err
	}
	if list := ParseBTTrackers(string(body)); len(list) > 0 {
		return list, nil
	}
	return nil, errors.New("empty tracker list")
}
