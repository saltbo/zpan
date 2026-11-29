package config

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/docker/go-units"
	"github.com/spf13/viper"
)

type Config struct {
	ServerURL          string
	Token              string
	Engine             string
	DownloadDir        string
	StateDir           string
	GeoIPDBPath        string
	PollInterval       time.Duration
	ShutdownTimeout    time.Duration
	MaxConcurrentTasks int
	BTListenPort       int
	// BTTrackers, trackers separated by commas or new lines, are added to
	// every torrent in place of the list BTTrackerListURL serves; with both
	// empty the bundled list is.
	BTTrackers       string
	BTTrackerListURL string
	// StreamEnabled runs StremThru adds on the built-in streaming engine,
	// listening on StreamListenPort (docs/design/torrents.md §14).
	StreamEnabled    bool
	StreamListenPort int
	// StreamDownloadLimit and StreamUploadLimit cap the streaming engine in
	// bytes per second; 0 is unlimited. The configured engine's own limits do
	// not reach it.
	StreamDownloadLimit   int64
	StreamUploadLimit     int64
	Aria2URL              string
	Aria2Secret           string
	QBittorrentURL        string
	QBittorrentUser       string
	QBittorrentPass       string
	QBittorrentAPIKey     string
	SeedEnabled           bool
	SeedDuration          time.Duration
	SeedCacheLimit        int64
	SeedRatio             float64
	SeedMaxConcurrent     int
	Aria2Configured       bool
	QBittorrentConfigured bool
	Scrape                ScrapeConfig
}

// ScrapeConfig turns on media scraping for every task the downloader runs.
type ScrapeConfig struct {
	Enabled bool
	// TMDBToken is a TMDB API Read Access Token (v4).
	TMDBToken string
	// Language is a TMDB language tag such as en-US or zh-CN.
	Language     string
	TMDBAPIURL   string
	TMDBImageURL string
}

const (
	DefaultServerURL      = "http://localhost:5173"
	DefaultAria2URL       = "ws://127.0.0.1:6800/jsonrpc"
	DefaultQBittorrentURL = "http://127.0.0.1:8080"
	DefaultScrapeLanguage = "en-US"
	// DefaultBTTrackerListURL serves the trackers every engine adds to each
	// torrent, one per line; it is fetched again every 12 hours.
	DefaultBTTrackerListURL = "https://cf.trackerslist.com/best.txt"
	// DefaultShutdownTimeout matches the stop_grace_period of the compose files
	// in deploy/, which leave a little more for the final reports.
	DefaultShutdownTimeout = "5m"
)

func Defaults(v *viper.Viper) {
	home, _ := os.UserHomeDir()
	v.SetDefault("server_url", DefaultServerURL)
	v.SetDefault("token", "")
	v.SetDefault("downloader.engine", "auto")
	v.SetDefault("downloader.download_dir", filepath.Join(home, "Downloads", "zpan"))
	v.SetDefault("downloader.state_dir", defaultStateDir(home))
	v.SetDefault("downloader.geoip_db", defaultGeoIPDBPath(home))
	v.SetDefault("downloader.poll_interval", "5s")
	v.SetDefault("downloader.shutdown_timeout", DefaultShutdownTimeout)
	v.SetDefault("downloader.max_concurrent_tasks", 5)
	v.SetDefault("downloader.bt_listen_port", 6881)
	v.SetDefault("downloader.bt_tracker_list_url", DefaultBTTrackerListURL)
	v.SetDefault("downloader.stream.enabled", true)
	v.SetDefault("downloader.stream.listen_port", 6882)
	v.SetDefault("downloader.aria2.url", DefaultAria2URL)
	v.SetDefault("downloader.qbittorrent.url", DefaultQBittorrentURL)
	v.SetDefault("downloader.seed.enabled", true)
	v.SetDefault("downloader.seed.duration", "1h")
	v.SetDefault("downloader.seed.cache_limit", "10GB")
	v.SetDefault("downloader.seed.ratio", 0)
	v.SetDefault("downloader.seed.max_concurrent", 10)
	v.SetDefault("downloader.scrape.enabled", false)
	v.SetDefault("downloader.scrape.language", DefaultScrapeLanguage)
}

func Load(v *viper.Viper) (Config, error) {
	v.SetEnvPrefix("zpan")
	v.SetEnvKeyReplacer(strings.NewReplacer(".", "_"))
	v.AutomaticEnv()

	if err := v.ReadInConfig(); err != nil {
		var notFound viper.ConfigFileNotFoundError
		if !errors.As(err, &notFound) && !errors.Is(err, os.ErrNotExist) {
			return Config{}, err
		}
	}
	aria2Configured := explicitValue(v, "downloader.aria2.url") || explicitValue(v, "downloader.aria2.secret")
	qbittorrentConfigured := explicitValue(v, "downloader.qbittorrent.url") ||
		explicitValue(v, "downloader.qbittorrent.username") ||
		explicitValue(v, "downloader.qbittorrent.password") ||
		explicitValue(v, "downloader.qbittorrent.api_key")
	Defaults(v)

	interval, err := time.ParseDuration(v.GetString("downloader.poll_interval"))
	if err != nil {
		return Config{}, err
	}
	shutdownTimeout, err := time.ParseDuration(v.GetString("downloader.shutdown_timeout"))
	if err != nil {
		return Config{}, fmt.Errorf("downloader.shutdown_timeout: %w", err)
	}
	seedDuration, err := time.ParseDuration(v.GetString("downloader.seed.duration"))
	if err != nil {
		return Config{}, err
	}
	streamDownloadLimit, err := parseBytes(v.GetString("downloader.stream.download_limit"))
	if err != nil {
		return Config{}, fmt.Errorf("downloader.stream.download_limit: %w", err)
	}
	streamUploadLimit, err := parseBytes(v.GetString("downloader.stream.upload_limit"))
	if err != nil {
		return Config{}, fmt.Errorf("downloader.stream.upload_limit: %w", err)
	}
	seedCacheLimit, err := parseBytes(v.GetString("downloader.seed.cache_limit"))
	if err != nil {
		return Config{}, err
	}

	cfg := Config{
		ServerURL:           strings.TrimRight(v.GetString("server_url"), "/"),
		Token:               v.GetString("token"),
		Engine:              v.GetString("downloader.engine"),
		DownloadDir:         v.GetString("downloader.download_dir"),
		StateDir:            v.GetString("downloader.state_dir"),
		GeoIPDBPath:         v.GetString("downloader.geoip_db"),
		PollInterval:        interval,
		ShutdownTimeout:     shutdownTimeout,
		MaxConcurrentTasks:  v.GetInt("downloader.max_concurrent_tasks"),
		BTListenPort:        v.GetInt("downloader.bt_listen_port"),
		BTTrackers:          v.GetString("downloader.bt_trackers"),
		BTTrackerListURL:    strings.TrimSpace(v.GetString("downloader.bt_tracker_list_url")),
		StreamEnabled:       v.GetBool("downloader.stream.enabled"),
		StreamListenPort:    v.GetInt("downloader.stream.listen_port"),
		StreamDownloadLimit: streamDownloadLimit,
		StreamUploadLimit:   streamUploadLimit,
		Aria2URL:            v.GetString("downloader.aria2.url"),
		Aria2Secret:         v.GetString("downloader.aria2.secret"),
		QBittorrentURL:      v.GetString("downloader.qbittorrent.url"),
		QBittorrentUser:     v.GetString("downloader.qbittorrent.username"),
		QBittorrentPass:     v.GetString("downloader.qbittorrent.password"),
		QBittorrentAPIKey:   strings.TrimSpace(v.GetString("downloader.qbittorrent.api_key")),
		SeedEnabled:         v.GetBool("downloader.seed.enabled"),
		SeedDuration:        seedDuration,
		SeedCacheLimit:      seedCacheLimit,
		SeedRatio:           v.GetFloat64("downloader.seed.ratio"),
		SeedMaxConcurrent:   v.GetInt("downloader.seed.max_concurrent"),
		Scrape: ScrapeConfig{
			Enabled:      v.GetBool("downloader.scrape.enabled"),
			TMDBToken:    strings.TrimSpace(v.GetString("downloader.scrape.tmdb_token")),
			Language:     strings.TrimSpace(v.GetString("downloader.scrape.language")),
			TMDBAPIURL:   strings.TrimSpace(v.GetString("downloader.scrape.tmdb_api_url")),
			TMDBImageURL: strings.TrimSpace(v.GetString("downloader.scrape.tmdb_image_url")),
		},
		Aria2Configured: aria2Configured &&
			(v.GetString("downloader.aria2.url") != DefaultAria2URL || v.GetString("downloader.aria2.secret") != ""),
		QBittorrentConfigured: qbittorrentConfigured &&
			(v.GetString("downloader.qbittorrent.url") != DefaultQBittorrentURL ||
				v.GetString("downloader.qbittorrent.username") != "" ||
				v.GetString("downloader.qbittorrent.password") != "" ||
				strings.TrimSpace(v.GetString("downloader.qbittorrent.api_key")) != ""),
	}
	if cfg.ServerURL == "" {
		return Config{}, errors.New("server_url is required")
	}
	if cfg.MaxConcurrentTasks < 1 {
		return Config{}, errors.New("max_concurrent_tasks must be at least 1")
	}
	if cfg.BTListenPort < 1 || cfg.BTListenPort > 65535 {
		return Config{}, errors.New("downloader.bt_listen_port must be between 1 and 65535")
	}
	if cfg.StreamEnabled && (cfg.StreamListenPort < 1 || cfg.StreamListenPort > 65535) {
		return Config{}, errors.New("downloader.stream.listen_port must be between 1 and 65535")
	}
	if cfg.StateDir == "" {
		return Config{}, errors.New("state_dir is required")
	}
	if cfg.ShutdownTimeout < 0 {
		return Config{}, errors.New("downloader.shutdown_timeout must not be negative")
	}
	if cfg.SeedDuration < 0 {
		return Config{}, errors.New("downloader.seed.duration must not be negative")
	}
	if cfg.SeedCacheLimit < 0 {
		return Config{}, errors.New("downloader.seed.cache_limit must not be negative")
	}
	if cfg.SeedRatio < 0 {
		return Config{}, errors.New("downloader.seed.ratio must not be negative")
	}
	if cfg.SeedMaxConcurrent < 0 {
		return Config{}, errors.New("downloader.seed.max_concurrent must not be negative")
	}
	if cfg.Scrape.Enabled && cfg.Scrape.TMDBToken == "" {
		return Config{}, errors.New("downloader.scrape.tmdb_token is required when downloader.scrape.enabled is true")
	}
	if cfg.Scrape.Language == "" {
		return Config{}, errors.New("downloader.scrape.language must not be empty")
	}
	return cfg, nil
}

func explicitValue(v *viper.Viper, key string) bool {
	return v.IsSet(key)
}

func WriteDefaultConfig(path string, serverURL string) error {
	home, _ := os.UserHomeDir()
	cfg := Config{
		ServerURL:          strings.TrimRight(nonEmpty(serverURL, DefaultServerURL), "/"),
		Engine:             "auto",
		DownloadDir:        filepath.Join(home, "Downloads", "zpan"),
		StateDir:           defaultStateDir(home),
		GeoIPDBPath:        defaultGeoIPDBPath(home),
		PollInterval:       5 * time.Second,
		ShutdownTimeout:    5 * time.Minute,
		MaxConcurrentTasks: 5,
		BTListenPort:       6881,
		StreamEnabled:      true,
		StreamListenPort:   6882,
		SeedEnabled:        true,
		SeedDuration:       time.Hour,
		SeedCacheLimit:     10_000_000_000,
		SeedRatio:          0,
		SeedMaxConcurrent:  10,
	}
	return createConfigFile(path, defaultConfigYAML(cfg))
}

func WriteConfig(path string, cfg Config, token string) error {
	cfg.Token = token
	return writeConfigFile(path, configYAML(cfg, false))
}

func createConfigFile(path string, content string) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	file, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	defer file.Close()
	_, err = file.WriteString(content)
	return err
}

func writeConfigFile(path string, content string) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	return os.WriteFile(path, []byte(content), 0o600)
}

func defaultConfigYAML(cfg Config) string {
	return "# ZPan CLI configuration\n" +
		"# token is written automatically after device login.\n" +
		"# token: \"\"\n\n" +
		configYAML(cfg, true)
}

func configYAML(cfg Config, includeRuntimeHints bool) string {
	var b strings.Builder
	fmt.Fprintf(&b, "server_url: %s\n", yamlString(cfg.ServerURL))
	if cfg.Token != "" {
		fmt.Fprintf(&b, "token: %s\n", yamlString(cfg.Token))
	}
	b.WriteString("downloader:\n")
	fmt.Fprintf(&b, "  engine: %s\n", yamlString(nonEmpty(cfg.Engine, "auto")))
	fmt.Fprintf(&b, "  download_dir: %s\n", yamlString(cfg.DownloadDir))
	fmt.Fprintf(&b, "  state_dir: %s\n", yamlString(cfg.StateDir))
	home, _ := os.UserHomeDir()
	fmt.Fprintf(&b, "  geoip_db: %s\n", yamlString(nonEmpty(cfg.GeoIPDBPath, defaultGeoIPDBPath(home))))
	fmt.Fprintf(&b, "  poll_interval: %s\n", yamlString(formatDuration(cfg.PollInterval, "5s")))
	fmt.Fprintf(&b, "  shutdown_timeout: %s\n", yamlString(formatDuration(cfg.ShutdownTimeout, "0s")))
	fmt.Fprintf(&b, "  max_concurrent_tasks: %d\n", cfg.MaxConcurrentTasks)
	fmt.Fprintf(&b, "  bt_listen_port: %d\n", nonZero(cfg.BTListenPort, 6881))
	if cfg.BTTrackers != "" {
		fmt.Fprintf(&b, "  bt_trackers: %s\n", yamlString(cfg.BTTrackers))
	}
	if cfg.BTTrackerListURL != "" && cfg.BTTrackerListURL != DefaultBTTrackerListURL {
		fmt.Fprintf(&b, "  bt_tracker_list_url: %s\n", yamlString(cfg.BTTrackerListURL))
	}
	b.WriteString("  seed:\n")
	fmt.Fprintf(&b, "    enabled: %t\n", cfg.SeedEnabled)
	fmt.Fprintf(&b, "    duration: %s\n", yamlString(formatDuration(cfg.SeedDuration, "1h")))
	fmt.Fprintf(&b, "    cache_limit: %s\n", yamlString(formatSeedCacheLimit(cfg.SeedCacheLimit)))
	fmt.Fprintf(&b, "    ratio: %s\n", strconv.FormatFloat(cfg.SeedRatio, 'f', -1, 64))
	fmt.Fprintf(&b, "    max_concurrent: %d\n", nonZero(cfg.SeedMaxConcurrent, 10))
	b.WriteString("  stream:\n")
	fmt.Fprintf(&b, "    enabled: %t\n", cfg.StreamEnabled)
	fmt.Fprintf(&b, "    listen_port: %d\n", nonZero(cfg.StreamListenPort, 6882))
	if cfg.StreamDownloadLimit > 0 {
		fmt.Fprintf(&b, "    download_limit: %s\n", yamlString(strconv.FormatInt(cfg.StreamDownloadLimit, 10)))
	}
	if cfg.StreamUploadLimit > 0 {
		fmt.Fprintf(&b, "    upload_limit: %s\n", yamlString(strconv.FormatInt(cfg.StreamUploadLimit, 10)))
	}
	if cfg.Scrape.Enabled {
		b.WriteString("  scrape:\n")
		b.WriteString("    enabled: true\n")
		fmt.Fprintf(&b, "    tmdb_token: %s\n", yamlString(cfg.Scrape.TMDBToken))
		fmt.Fprintf(&b, "    language: %s\n", yamlString(nonEmpty(cfg.Scrape.Language, DefaultScrapeLanguage)))
		if cfg.Scrape.TMDBAPIURL != "" {
			fmt.Fprintf(&b, "    tmdb_api_url: %s\n", yamlString(cfg.Scrape.TMDBAPIURL))
		}
		if cfg.Scrape.TMDBImageURL != "" {
			fmt.Fprintf(&b, "    tmdb_image_url: %s\n", yamlString(cfg.Scrape.TMDBImageURL))
		}
	}
	if shouldWriteAria2Config(cfg) {
		b.WriteString("  aria2:\n")
		fmt.Fprintf(&b, "    url: %s\n", yamlString(nonEmpty(cfg.Aria2URL, DefaultAria2URL)))
		if cfg.Aria2Secret != "" {
			fmt.Fprintf(&b, "    secret: %s\n", yamlString(cfg.Aria2Secret))
		}
	}
	if shouldWriteQBittorrentConfig(cfg) {
		b.WriteString("  qbittorrent:\n")
		fmt.Fprintf(&b, "    url: %s\n", yamlString(nonEmpty(cfg.QBittorrentURL, DefaultQBittorrentURL)))
		if cfg.QBittorrentUser != "" {
			fmt.Fprintf(&b, "    username: %s\n", yamlString(cfg.QBittorrentUser))
		}
		if cfg.QBittorrentPass != "" {
			fmt.Fprintf(&b, "    password: %s\n", yamlString(cfg.QBittorrentPass))
		}
		if cfg.QBittorrentAPIKey != "" {
			fmt.Fprintf(&b, "    api_key: %s\n", yamlString(cfg.QBittorrentAPIKey))
		}
	}
	if includeRuntimeHints {
		b.WriteString("\n")
		b.WriteString("  # To connect an external aria2 runtime, set engine to \"aria2\"\n")
		b.WriteString("  # and uncomment this block.\n")
		fmt.Fprintf(&b, "  # aria2:\n")
		fmt.Fprintf(&b, "  #   url: %s\n", yamlString(DefaultAria2URL))
		fmt.Fprintf(&b, "  #   secret: %s\n", yamlString("optional-rpc-secret"))
		b.WriteString("\n")
		b.WriteString("  # To connect an external qBittorrent runtime, set engine to \"qbittorrent\"\n")
		b.WriteString("  # and uncomment this block.\n")
		fmt.Fprintf(&b, "  # qbittorrent:\n")
		fmt.Fprintf(&b, "  #   url: %s\n", yamlString(DefaultQBittorrentURL))
		fmt.Fprintf(&b, "  #   username: %s\n", yamlString("admin"))
		fmt.Fprintf(&b, "  #   password: %s\n", yamlString("password"))
		b.WriteString("  #   # Or authenticate with a qBittorrent WebUI API key instead:\n")
		fmt.Fprintf(&b, "  #   # api_key: %s\n", yamlString("your-qbittorrent-api-key"))
		b.WriteString("\n")
		b.WriteString("  # Every engine adds the trackers this list serves to each torrent; it is\n")
		b.WriteString("  # fetched again every 12 hours. bt_trackers, separated by commas or new\n")
		b.WriteString("  # lines, replaces it.\n")
		fmt.Fprintf(&b, "  # bt_tracker_list_url: %s\n", yamlString(DefaultBTTrackerListURL))
		fmt.Fprintf(&b, "  # bt_trackers: %s\n", yamlString("udp://tracker.opentrackr.org:1337/announce"))
		b.WriteString("\n")
		b.WriteString("  # To upload movies as \"Title (Year)/\" with posters and .nfo files,\n")
		b.WriteString("  # add a TMDB API Read Access Token and uncomment this block.\n")
		b.WriteString("  # scrape:\n")
		b.WriteString("  #   enabled: true\n")
		fmt.Fprintf(&b, "  #   tmdb_token: %s\n", yamlString("your-tmdb-read-access-token"))
		fmt.Fprintf(&b, "  #   language: %s\n", yamlString(DefaultScrapeLanguage))
	}
	return b.String()
}

func shouldWriteAria2Config(cfg Config) bool {
	return strings.EqualFold(cfg.Engine, "aria2") || cfg.Aria2Configured
}

func shouldWriteQBittorrentConfig(cfg Config) bool {
	return strings.EqualFold(cfg.Engine, "qbittorrent") || cfg.QBittorrentConfigured
}

func yamlString(value string) string {
	return strconv.Quote(value)
}

func nonEmpty(value string, fallback string) string {
	if value == "" {
		return fallback
	}
	return value
}

func nonZero(value int, fallback int) int {
	if value == 0 {
		return fallback
	}
	return value
}

func defaultGeoIPDBPath(home string) string {
	if dataHome := os.Getenv("XDG_DATA_HOME"); dataHome != "" {
		return filepath.Join(dataHome, "zpan", "geoip.mmdb")
	}
	return filepath.Join(home, ".local", "share", "zpan", "geoip.mmdb")
}

func formatSeedCacheLimit(value int64) string {
	if value == 10_000_000_000 {
		return "10GB"
	}
	return strconv.FormatInt(value, 10)
}

func formatDuration(value time.Duration, fallback string) string {
	if value == 0 {
		return fallback
	}
	if value == time.Hour {
		return "1h"
	}
	if value%time.Second == 0 {
		return value.String()
	}
	return value.String()
}

func parseBytes(value string) (int64, error) {
	value = strings.TrimSpace(value)
	if value == "" {
		return 0, nil
	}
	parsed, err := units.FromHumanSize(value)
	if err != nil {
		return 0, err
	}
	return parsed, nil
}

func DefaultConfigPath() string {
	home, err := os.UserHomeDir()
	if err != nil {
		return "config.yaml"
	}
	return filepath.Join(home, ".config", "zpan", "config.yaml")
}

func defaultStateDir(home string) string {
	if home == "" {
		return filepath.Join(".zpan", "downloader")
	}
	return filepath.Join(home, ".local", "state", "zpan", "downloader")
}
