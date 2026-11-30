package config

import (
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/spf13/viper"
)

func TestLoadParsesSeedPolicy(t *testing.T) {
	v := viper.New()
	v.Set("server_url", "http://localhost:5173")
	v.Set("token", "token")
	v.Set("downloader.seed.enabled", true)
	v.Set("downloader.seed.duration", "30m")
	v.Set("downloader.seed.cache_limit", "10GB")
	v.Set("downloader.seed.ratio", 1.5)
	v.Set("downloader.seed.max_concurrent", 7)

	cfg, err := Load(v)
	if err != nil {
		t.Fatalf("Load returned error: %v", err)
	}
	if !cfg.SeedEnabled {
		t.Fatal("expected seed policy to be enabled")
	}
	if cfg.SeedMaxConcurrent != 7 {
		t.Fatalf("expected seed max_concurrent 7, got %d", cfg.SeedMaxConcurrent)
	}
	if cfg.SeedDuration != 30*time.Minute {
		t.Fatalf("expected seed duration 30m, got %s", cfg.SeedDuration)
	}
	if cfg.SeedCacheLimit != 10_000_000_000 {
		t.Fatalf("expected seed cache limit 10GB, got %d", cfg.SeedCacheLimit)
	}
	if cfg.SeedRatio != 1.5 {
		t.Fatalf("expected seed ratio 1.5, got %f", cfg.SeedRatio)
	}
	if cfg.Token != "token" {
		t.Fatalf("expected global token to be loaded, got %q", cfg.Token)
	}
}

func TestLoadUsesSafeSeedDefaults(t *testing.T) {
	v := viper.New()
	v.Set("server_url", "http://localhost:5173")

	cfg, err := Load(v)
	if err != nil {
		t.Fatalf("Load returned error: %v", err)
	}
	if !cfg.SeedEnabled {
		t.Fatal("expected seed policy to be enabled by default")
	}
	if cfg.SeedDuration != time.Hour {
		t.Fatalf("expected default seed duration 1h, got %s", cfg.SeedDuration)
	}
	if cfg.SeedCacheLimit != 10_000_000_000 {
		t.Fatalf("expected default seed cache limit 10GB, got %d", cfg.SeedCacheLimit)
	}
	if cfg.SeedMaxConcurrent != 10 {
		t.Fatalf("expected default seed max_concurrent 10, got %d", cfg.SeedMaxConcurrent)
	}
	if cfg.Token != "" {
		t.Fatalf("expected missing token to be accepted for device login bootstrap, got %q", cfg.Token)
	}
	if cfg.BTListenPort != 6881 {
		t.Fatalf("expected default BT listen port 6881, got %d", cfg.BTListenPort)
	}
}

func TestLoadParsesBTListenPort(t *testing.T) {
	v := viper.New()
	v.Set("server_url", "http://localhost:5173")
	v.Set("downloader.bt_listen_port", 51413)

	cfg, err := Load(v)
	if err != nil {
		t.Fatalf("Load returned error: %v", err)
	}
	if cfg.BTListenPort != 51413 {
		t.Fatalf("expected BT listen port 51413, got %d", cfg.BTListenPort)
	}
}

func TestLoadDoesNotTreatDefaultRuntimeURLsAsConfigured(t *testing.T) {
	v := viper.New()
	v.Set("server_url", "http://localhost:5173")

	cfg, err := Load(v)
	if err != nil {
		t.Fatalf("Load returned error: %v", err)
	}
	if cfg.Aria2Configured {
		t.Fatal("default aria2 url should not force configured external runtime mode")
	}
	if cfg.QBittorrentConfigured {
		t.Fatal("default qbittorrent url should not force configured external runtime mode")
	}
}

func TestLoadTreatsExternalRuntimeOverridesAsConfigured(t *testing.T) {
	v := viper.New()
	v.Set("server_url", "http://localhost:5173")
	v.Set("downloader.aria2.url", "ws://aria2:6800/jsonrpc")

	cfg, err := Load(v)
	if err != nil {
		t.Fatalf("Load returned error: %v", err)
	}
	if !cfg.Aria2Configured {
		t.Fatal("expected custom aria2 url to configure external runtime mode")
	}
}

func TestLoadRejectsInvalidSeedPolicy(t *testing.T) {
	tests := []struct {
		name  string
		key   string
		value string
	}{
		{name: "duration", key: "downloader.seed.duration", value: "-1s"},
		{name: "cache limit", key: "downloader.seed.cache_limit", value: "-1GB"},
		{name: "ratio", key: "downloader.seed.ratio", value: "-1"},
		{name: "max concurrent", key: "downloader.seed.max_concurrent", value: "-1"},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			v := viper.New()
			v.Set("server_url", "http://localhost:5173")
			v.Set("token", "token")
			v.Set(tt.key, tt.value)

			if _, err := Load(v); err == nil {
				t.Fatal("expected Load to reject invalid seed policy")
			}
		})
	}
}

func TestLoadRejectsInvalidBTListenPort(t *testing.T) {
	for _, port := range []int{0, 65536} {
		t.Run(strconv.Itoa(port), func(t *testing.T) {
			v := viper.New()
			v.Set("server_url", "http://localhost:5173")
			v.Set("downloader.bt_listen_port", port)

			if _, err := Load(v); err == nil {
				t.Fatal("expected Load to reject invalid BT listen port")
			}
		})
	}
}

func TestWriteDefaultConfigWritesCommentedRuntimeHints(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config.yaml")
	if err := WriteDefaultConfig(path, "https://zpan.space/"); err != nil {
		t.Fatal(err)
	}
	content, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	text := string(content)
	if !strings.Contains(text, `server_url: "https://zpan.space"`) {
		t.Fatalf("expected custom server URL, got:\n%s", text)
	}
	if strings.Contains(text, "token:") && !strings.Contains(text, "# token:") {
		t.Fatalf("expected token to be commented in default config, got:\n%s", text)
	}
	if hasConfigLine(text, "  aria2:") {
		t.Fatalf("default config should not enable aria2 runtime block, got:\n%s", text)
	}
	if hasConfigLine(text, "  qbittorrent:") {
		t.Fatalf("default config should not enable qbittorrent runtime block, got:\n%s", text)
	}
	if !strings.Contains(text, "  #   url: \"ws://127.0.0.1:6800/jsonrpc\"") {
		t.Fatalf("expected commented aria2 runtime hint, got:\n%s", text)
	}
	if !strings.Contains(text, "  bt_listen_port: 6881") {
		t.Fatalf("expected default BT listen port, got:\n%s", text)
	}
	if !strings.Contains(text, `  # bt_tracker_list_url: "`+DefaultBTTrackerListURL+`"`) || hasConfigLine(text, "  bt_trackers:") {
		t.Fatalf("expected a commented tracker hint, got:\n%s", text)
	}
}

func TestWriteConfigStoresGlobalTokenAndOmitsDefaultRuntimeBlocks(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config.yaml")
	cfg := Config{
		ServerURL:          "https://zpan.space",
		Engine:             "auto",
		DownloadDir:        "/downloads",
		StateDir:           "/state",
		PollInterval:       5 * time.Second,
		MaxConcurrentTasks: 5,
		BTListenPort:       51413,
		SeedEnabled:        true,
		SeedDuration:       time.Hour,
		SeedCacheLimit:     10_000_000_000,
	}
	if err := WriteConfig(path, cfg, "download-token"); err != nil {
		t.Fatal(err)
	}
	content, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	text := string(content)
	if !strings.Contains(text, "token: \"download-token\"") {
		t.Fatalf("expected global token, got:\n%s", text)
	}
	if strings.Contains(text, "downloader:\n  token:") || hasConfigLine(text, "  aria2:") || hasConfigLine(text, "  qbittorrent:") {
		t.Fatalf("expected no downloader token or default runtime blocks, got:\n%s", text)
	}
	if !strings.Contains(text, "  bt_listen_port: 51413") {
		t.Fatalf("expected custom BT listen port, got:\n%s", text)
	}
}

func TestConfigFormattingHelpers(t *testing.T) {
	t.Setenv("XDG_DATA_HOME", "/xdg/data")
	if got := defaultGeoIPDBPath("/home/me"); got != filepath.Join("/xdg/data", "zpan", "geoip.mmdb") {
		t.Fatalf("unexpected xdg geoip path: %s", got)
	}
	t.Setenv("XDG_DATA_HOME", "")
	if got := defaultGeoIPDBPath("/home/me"); got != filepath.Join("/home/me", ".local", "share", "zpan", "geoip.mmdb") {
		t.Fatalf("unexpected default geoip path: %s", got)
	}
	if got := defaultStateDir(""); got != filepath.Join(".zpan", "downloader") {
		t.Fatalf("unexpected empty-home state dir: %s", got)
	}
	if got := defaultStateDir("/home/me"); got != filepath.Join("/home/me", ".local", "state", "zpan", "downloader") {
		t.Fatalf("unexpected state dir: %s", got)
	}
	if got := formatSeedCacheLimit(1234); got != "1234" {
		t.Fatalf("unexpected seed cache limit: %s", got)
	}
	if got := formatDuration(0, "5s"); got != "5s" {
		t.Fatalf("unexpected fallback duration: %s", got)
	}
	if got := formatDuration(time.Hour, "5s"); got != "1h" {
		t.Fatalf("unexpected hour duration: %s", got)
	}
	if got := formatDuration(1500*time.Millisecond, "5s"); got != "1.5s" {
		t.Fatalf("unexpected fractional duration: %s", got)
	}
	if got := DefaultConfigPath(); !strings.HasSuffix(got, filepath.Join(".config", "zpan", "config.yaml")) {
		t.Fatalf("unexpected default config path: %s", got)
	}
}

func TestWriteRuntimeBlocksWhenConfigured(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config.yaml")
	cfg := Config{
		ServerURL:             "https://zpan.space",
		Engine:                "qbittorrent",
		DownloadDir:           "/downloads",
		StateDir:              "/state",
		PollInterval:          time.Second,
		MaxConcurrentTasks:    1,
		SeedDuration:          time.Minute,
		SeedMaxConcurrent:     1,
		Aria2Configured:       true,
		Aria2Secret:           "secret",
		QBittorrentConfigured: true,
		QBittorrentUser:       "admin",
		QBittorrentPass:       "password",
	}
	if err := WriteConfig(path, cfg, "token"); err != nil {
		t.Fatal(err)
	}
	text := readConfigFile(t, path)
	if !hasConfigLine(text, "  aria2:") || !strings.Contains(text, `    secret: "secret"`) {
		t.Fatalf("expected aria2 runtime block, got:\n%s", text)
	}
	if !hasConfigLine(text, "  qbittorrent:") ||
		!strings.Contains(text, `    username: "admin"`) ||
		!strings.Contains(text, `    password: "password"`) {
		t.Fatalf("expected qbittorrent runtime block, got:\n%s", text)
	}
}

func readConfigFile(t *testing.T, path string) string {
	t.Helper()
	content, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return string(content)
}

func hasConfigLine(text string, line string) bool {
	return slices.Contains(strings.Split(text, "\n"), line)
}

func TestLoadScrapeConfig(t *testing.T) {
	v := viper.New()
	v.Set("server_url", "http://localhost:5173")
	cfg, err := Load(v)
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Scrape.Enabled || cfg.Scrape.Language != "en-US" {
		t.Fatalf("scraping defaults = %+v", cfg.Scrape)
	}

	v = viper.New()
	v.Set("server_url", "http://localhost:5173")
	v.Set("downloader.scrape.enabled", true)
	if _, err := Load(v); err == nil || !strings.Contains(err.Error(), "tmdb_token") {
		t.Fatalf("scraping without a token: %v", err)
	}

	v.Set("downloader.scrape.tmdb_token", " secret ")
	v.Set("downloader.scrape.language", "zh-CN")
	v.Set("downloader.scrape.tmdb_api_url", "https://tmdb.example/3")
	cfg, err = Load(v)
	if err != nil {
		t.Fatal(err)
	}
	if !cfg.Scrape.Enabled || cfg.Scrape.TMDBToken != "secret" || cfg.Scrape.Language != "zh-CN" || cfg.Scrape.TMDBAPIURL != "https://tmdb.example/3" {
		t.Fatalf("scrape = %+v", cfg.Scrape)
	}
	path := filepath.Join(t.TempDir(), "config.yaml")
	if err := WriteConfig(path, cfg, "token"); err != nil {
		t.Fatal(err)
	}
	written, _ := os.ReadFile(path)
	for _, line := range []string{"  scrape:\n    enabled: true\n", `tmdb_token: "secret"`, `language: "zh-CN"`, `tmdb_api_url: "https://tmdb.example/3"`} {
		if !strings.Contains(string(written), line) {
			t.Fatalf("written config lacks %q:\n%s", line, written)
		}
	}
}

// [spec: download-tasks/qbittorrent-api-key-auth]
func TestLoadReadsQBittorrentAPIKeyFromYAML(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config.yaml")
	if err := os.WriteFile(path, []byte("server_url: http://localhost:5173\ndownloader:\n  qbittorrent:\n    url: http://qbit:8080\n    api_key: yaml-key\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	v := viper.New()
	v.SetConfigFile(path)

	cfg, err := Load(v)
	if err != nil {
		t.Fatalf("Load returned error: %v", err)
	}
	if cfg.QBittorrentAPIKey != "yaml-key" || cfg.QBittorrentURL != "http://qbit:8080" {
		t.Fatalf("unexpected qbittorrent config: url=%q key=%q", cfg.QBittorrentURL, cfg.QBittorrentAPIKey)
	}
	if !cfg.QBittorrentConfigured {
		t.Fatal("expected api key config to configure external qbittorrent")
	}
}

// [spec: download-tasks/qbittorrent-api-key-auth]
func TestLoadReadsQBittorrentAPIKeyFromEnv(t *testing.T) {
	t.Setenv("ZPAN_DOWNLOADER_QBITTORRENT_URL", "http://qbit:8080")
	t.Setenv("ZPAN_DOWNLOADER_QBITTORRENT_API_KEY", "env-key")
	v := viper.New()
	v.Set("server_url", "http://localhost:5173")

	cfg, err := Load(v)
	if err != nil {
		t.Fatalf("Load returned error: %v", err)
	}
	if cfg.QBittorrentAPIKey != "env-key" || cfg.QBittorrentURL != "http://qbit:8080" {
		t.Fatalf("unexpected qbittorrent config: url=%q key=%q", cfg.QBittorrentURL, cfg.QBittorrentAPIKey)
	}
	if !cfg.QBittorrentConfigured {
		t.Fatal("expected env api key to configure external qbittorrent")
	}
}

func TestLoadTreatsQBittorrentAPIKeyAloneAsConfigured(t *testing.T) {
	t.Setenv("ZPAN_DOWNLOADER_QBITTORRENT_API_KEY", "env-key")
	v := viper.New()
	v.Set("server_url", "http://localhost:5173")

	cfg, err := Load(v)
	if err != nil {
		t.Fatalf("Load returned error: %v", err)
	}
	if !cfg.QBittorrentConfigured || cfg.QBittorrentURL != DefaultQBittorrentURL {
		t.Fatalf("expected api key on the default url to configure external qbittorrent, got %#v", cfg)
	}
}

// [spec: download-tasks/qbittorrent-api-key-saved]
func TestWriteConfigStoresQBittorrentAPIKey(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config.yaml")
	cfg := Config{
		ServerURL:             "https://zpan.space",
		Engine:                "qbittorrent",
		DownloadDir:           "/downloads",
		StateDir:              "/state",
		PollInterval:          time.Second,
		MaxConcurrentTasks:    1,
		SeedDuration:          time.Minute,
		SeedMaxConcurrent:     1,
		QBittorrentConfigured: true,
		QBittorrentURL:        "http://qbit:8080",
		QBittorrentAPIKey:     "api-key",
	}
	if err := WriteConfig(path, cfg, "token"); err != nil {
		t.Fatal(err)
	}
	text := readConfigFile(t, path)
	if !hasConfigLine(text, `    api_key: "api-key"`) {
		t.Fatalf("expected qbittorrent api key, got:\n%s", text)
	}
	if strings.Contains(text, "    username:") || strings.Contains(text, "    password:") {
		t.Fatalf("expected no empty credentials, got:\n%s", text)
	}

	v := viper.New()
	v.SetConfigFile(path)
	loaded, err := Load(v)
	if err != nil {
		t.Fatalf("Load returned error: %v", err)
	}
	if loaded.QBittorrentAPIKey != "api-key" || !loaded.QBittorrentConfigured {
		t.Fatalf("expected written api key to round-trip, got %#v", loaded)
	}
}

func TestLoadParsesStreamingEngine(t *testing.T) {
	v := viper.New()
	v.Set("server_url", "http://localhost:5173")
	cfg, err := Load(v)
	if err != nil {
		t.Fatalf("Load returned error: %v", err)
	}
	if !cfg.StreamEnabled || cfg.StreamListenPort != 6882 || cfg.StreamDownloadLimit != 0 || cfg.StreamUploadLimit != 0 {
		t.Fatalf("defaults = %+v", cfg)
	}

	v = viper.New()
	v.Set("server_url", "http://localhost:5173")
	v.Set("downloader.stream.enabled", false)
	v.Set("downloader.stream.download_limit", "2MB")
	v.Set("downloader.stream.upload_limit", "500KB")
	cfg, err = Load(v)
	if err != nil {
		t.Fatalf("Load returned error: %v", err)
	}
	if cfg.StreamEnabled || cfg.StreamDownloadLimit != 2_000_000 || cfg.StreamUploadLimit != 500_000 {
		t.Fatalf("stream config = enabled %v, limits %d/%d", cfg.StreamEnabled, cfg.StreamDownloadLimit, cfg.StreamUploadLimit)
	}

	for key, value := range map[string]any{
		"downloader.stream.download_limit": "fast",
		"downloader.stream.upload_limit":   "slow",
		"downloader.stream.listen_port":    70000,
	} {
		v = viper.New()
		v.Set("server_url", "http://localhost:5173")
		v.Set(key, value)
		if _, err := Load(v); err == nil {
			t.Errorf("%s = %v loaded", key, value)
		}
	}
}

func TestWriteConfigKeepsTheStreamingEngineSettings(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config.yaml")
	cfg := Config{
		ServerURL:           "http://localhost:5173",
		DownloadDir:         "/downloads",
		StateDir:            "/state",
		MaxConcurrentTasks:  1,
		StreamEnabled:       false,
		StreamListenPort:    7000,
		StreamDownloadLimit: 2_000_000,
		StreamUploadLimit:   500_000,
	}
	if err := WriteConfig(path, cfg, "token"); err != nil {
		t.Fatal(err)
	}
	v := viper.New()
	v.SetConfigFile(path)
	loaded, err := Load(v)
	if err != nil {
		t.Fatal(err)
	}
	if loaded.StreamEnabled || loaded.StreamListenPort != 7000 || loaded.StreamDownloadLimit != 2_000_000 || loaded.StreamUploadLimit != 500_000 {
		t.Fatalf("reloaded stream config = %v %d %d %d", loaded.StreamEnabled, loaded.StreamListenPort, loaded.StreamDownloadLimit, loaded.StreamUploadLimit)
	}
}

func TestLoadShutdownTimeout(t *testing.T) {
	v := viper.New()
	v.Set("server_url", "http://localhost:5173")
	cfg, err := Load(v)
	if err != nil {
		t.Fatal(err)
	}
	if cfg.ShutdownTimeout != 5*time.Minute {
		t.Fatalf("expected default shutdown timeout 5m, got %s", cfg.ShutdownTimeout)
	}

	t.Setenv("ZPAN_DOWNLOADER_SHUTDOWN_TIMEOUT", "30s")
	cfg, err = Load(viper.New())
	if err != nil {
		t.Fatal(err)
	}
	if cfg.ShutdownTimeout != 30*time.Second {
		t.Fatalf("expected shutdown timeout from the environment, got %s", cfg.ShutdownTimeout)
	}

	t.Setenv("ZPAN_DOWNLOADER_SHUTDOWN_TIMEOUT", "-1s")
	if _, err := Load(viper.New()); err == nil {
		t.Fatal("expected a negative shutdown timeout to be rejected")
	}
}

// [spec: download-tasks/shared-tracker-list]
func TestLoadDefaultsTheTrackerListURL(t *testing.T) {
	v := viper.New()
	v.Set("server_url", "http://localhost:5173")

	cfg, err := Load(v)
	if err != nil {
		t.Fatal(err)
	}
	if cfg.BTTrackers != "" || cfg.BTTrackerListURL != DefaultBTTrackerListURL {
		t.Fatalf("trackers = %q, list url = %q", cfg.BTTrackers, cfg.BTTrackerListURL)
	}
}

// [spec: download-tasks/fixed-tracker-list]
func TestLoadReadsTrackersFromEnv(t *testing.T) {
	t.Setenv("ZPAN_DOWNLOADER_BT_TRACKERS", "udp://one/announce\nudp://two/announce")
	t.Setenv("ZPAN_DOWNLOADER_BT_TRACKER_LIST_URL", " https://trackers.example/best.txt ")
	v := viper.New()
	v.Set("server_url", "http://localhost:5173")

	cfg, err := Load(v)
	if err != nil {
		t.Fatal(err)
	}
	if cfg.BTTrackers != "udp://one/announce\nudp://two/announce" || cfg.BTTrackerListURL != "https://trackers.example/best.txt" {
		t.Fatalf("trackers = %q, list url = %q", cfg.BTTrackers, cfg.BTTrackerListURL)
	}
}

func TestWriteConfigKeepsTheTrackerSettings(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config.yaml")
	cfg := Config{
		ServerURL:          "http://localhost:5173",
		DownloadDir:        "/downloads",
		StateDir:           "/state",
		MaxConcurrentTasks: 1,
		BTTrackers:         "udp://one/announce,udp://two/announce",
		BTTrackerListURL:   "https://trackers.example/best.txt",
	}
	if err := WriteConfig(path, cfg, "token"); err != nil {
		t.Fatal(err)
	}
	v := viper.New()
	v.SetConfigFile(path)
	loaded, err := Load(v)
	if err != nil {
		t.Fatal(err)
	}
	if loaded.BTTrackers != cfg.BTTrackers || loaded.BTTrackerListURL != cfg.BTTrackerListURL {
		t.Fatalf("reloaded trackers = %q, list url = %q", loaded.BTTrackers, loaded.BTTrackerListURL)
	}
}

func TestWriteConfigOmitsTheDefaultTrackerListURL(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config.yaml")
	cfg := Config{ServerURL: "http://localhost:5173", MaxConcurrentTasks: 1, BTTrackerListURL: DefaultBTTrackerListURL}
	if err := WriteConfig(path, cfg, "token"); err != nil {
		t.Fatal(err)
	}
	content, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(content), "bt_tracker") {
		t.Fatalf("expected no tracker settings, got:\n%s", content)
	}
}

// The compose files in deploy/ publish the streaming engine's port from this
// variable, so it must reach downloader.stream.listen_port.
func TestLoadReadsTheStreamListenPortFromTheEnvironment(t *testing.T) {
	v := viper.New()
	v.Set("server_url", "http://localhost:5173")
	cfg, err := Load(v)
	if err != nil {
		t.Fatal(err)
	}
	if cfg.StreamListenPort != 6882 {
		t.Fatalf("expected default stream listen port 6882, got %d", cfg.StreamListenPort)
	}

	t.Setenv("ZPAN_DOWNLOADER_STREAM_LISTEN_PORT", "7000")
	cfg, err = Load(viper.New())
	if err != nil {
		t.Fatal(err)
	}
	if cfg.StreamListenPort != 7000 {
		t.Fatalf("expected stream listen port 7000 from the environment, got %d", cfg.StreamListenPort)
	}
}
