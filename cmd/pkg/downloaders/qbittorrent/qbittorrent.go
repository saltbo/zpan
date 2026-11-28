package qbittorrent

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/autobrr/go-qbittorrent"
	"github.com/saltbo/zpan/internal/downloader"
	"github.com/saltbo/zpan/pkg/downloaders/core"
	"github.com/saltbo/zpan/pkg/downloaders/httpdl"
	"github.com/saltbo/zpan/pkg/geoip"
	"github.com/saltbo/zpan/pkg/system"
)

func init() {
	downloader.Register("qbittorrent", false, configured, New)
}

func configured(cfg downloader.Config) bool {
	return cfg.QBittorrent.Configured
}

func New(cfg downloader.Config) (downloader.Downloader, error) {
	return &QBittorrent{
		URL:        cfg.QBittorrent.URL,
		Username:   cfg.QBittorrent.Username,
		Password:   cfg.QBittorrent.Password,
		APIKey:     cfg.QBittorrent.APIKey,
		Dir:        cfg.DownloadDir,
		StateDir:   cfg.StateDir,
		ListenPort: cfg.BTListenPort,
		RetainSeed: cfg.SeedEnabled,
		BtTrackers: cfg.Aria2.BtTrackers,
		Managed:    !cfg.QBittorrent.Configured && (cfg.Engine == "" || cfg.Engine == "auto" || cfg.Engine == "qbittorrent"),
		GeoIP:      cfg.GeoIP,
		export:     &exportSupport{},
	}, nil
}

type QBittorrent struct {
	URL      string
	Username string
	Password string
	// APIKey authenticates with a WebUI API key (Authorization: Bearer) in
	// place of the username and password.
	APIKey     string
	Dir        string
	StateDir   string
	ListenPort int
	RetainSeed bool
	BtTrackers string
	Managed    bool
	GeoIP      geoip.Resolver
	cmd        *exec.Cmd
	// export remembers whether the Web API has torrents/export; nil probes
	// every time.
	export *exportSupport
}

// torrents/export arrived in Web API 2.8.14 (qBittorrent 4.5.0).
var exportMinVersion = [3]int{2, 8, 14}

type exportSupport struct {
	mu        sync.Mutex
	known, ok bool
}

func (q QBittorrent) Name() string {
	return "qbittorrent"
}

func (q QBittorrent) Capabilities() downloader.Capabilities {
	return downloader.Capabilities{SourceTypes: []string{"magnet", "torrent", "torrent_url"}}
}

func (q *QBittorrent) Start(ctx context.Context) error {
	if !q.Managed {
		return nil
	}
	path, err := system.LookPathAny("qbittorrent-nox", "qbittorrent")
	if err != nil {
		return err
	}
	args, err := q.startArgs(path)
	if err != nil {
		return err
	}
	cmd := exec.Command(path, args...)
	system.ConfigureProcess(cmd)
	if err := cmd.Start(); err != nil {
		return err
	}
	q.cmd = cmd
	return nil
}

func (q *QBittorrent) Stop(ctx context.Context) error {
	if q.cmd == nil {
		return nil
	}
	var errs []error
	if q.cmd.Process != nil {
		if err := q.cmd.Process.Kill(); err != nil {
			errs = append(errs, fmt.Errorf("kill qbittorrent process: %w", err))
		}
	}
	done := make(chan error, 1)
	go func() { done <- q.cmd.Wait() }()
	select {
	case <-done:
	case <-ctx.Done():
		errs = append(errs, ctx.Err())
	}
	q.cmd = nil
	return errors.Join(errs...)
}

func (q QBittorrent) startArgs(path string) ([]string, error) {
	webURL, err := system.ParseLocalEngineURL(q.URL, "8080")
	if err != nil {
		return nil, err
	}
	args := []string{}
	if q.StateDir != "" {
		profileDir := filepath.Join(q.StateDir, "qbittorrent")
		trackers := core.BTTrackers(q.BtTrackers)
		if err := writeQBittorrentManagedConfig(profileDir, q.Dir, webURL.Port, listenPortString(q.ListenPort), trackers); err != nil {
			return nil, err
		}
		args = append(args, "--profile="+profileDir)
	}
	if strings.Contains(system.FilepathBase(path), "qbittorrent-nox") {
		args = append(args, "--webui-port="+webURL.Port)
	}
	return args, nil
}

func writeQBittorrentManagedConfig(profileDir string, downloadDir string, webUIPort string, listenPort string, trackers string) error {
	configDir := filepath.Join(profileDir, "qBittorrent", "config")
	if err := os.MkdirAll(configDir, 0o755); err != nil {
		return err
	}
	config := fmt.Sprintf(`[LegalNotice]
Accepted=true

[Preferences]
BitTorrent\DHT=true
BitTorrent\LSD=true
BitTorrent\PeX=true
Connection\PortRangeMin=%s
Downloads\SavePath=%s/
Session\AddTrackers=%s
Session\AddTrackersEnabled=true
WebUI\Address=127.0.0.1
WebUI\AuthSubnetWhitelist=127.0.0.1
WebUI\AuthSubnetWhitelistEnabled=true
WebUI\LocalHostAuth=false
WebUI\Port=%s
`, listenPort, filepath.ToSlash(downloadDir), strings.ReplaceAll(core.BTTrackersForQBittorrent(trackers), "|", `\n`), webUIPort)
	return os.WriteFile(filepath.Join(configDir, "qBittorrent.conf"), []byte(config), 0o600)
}

func listenPortString(port int) string {
	if port == 0 {
		return "6881"
	}
	return fmt.Sprint(port)
}

// Check asks the Web API for the app version with the configured credentials,
// so a qBittorrent with WebUI authentication answers instead of 403.
func (q QBittorrent) Check(ctx context.Context) error {
	ctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	// One attempt: a health check must fail fast, not retry a 403.
	qbt, err := q.connect(ctx, 1)
	// Only auth/login can fail here. qBittorrent 5 answers a wrong password with
	// 401, which the library reports as an unexpected status.
	if errors.Is(err, qbittorrent.ErrBadCredentials) || errors.Is(err, qbittorrent.ErrIPBanned) ||
		errors.Is(err, qbittorrent.ErrUnexpectedStatus) {
		return fmt.Errorf("%w: qbittorrent refused the login; check downloader.qbittorrent.username and password: %v",
			downloader.ErrEngineRejectedCredentials, err)
	}
	if err != nil {
		return err
	}
	version, err := qbt.GetAppVersionCtx(ctx)
	if err != nil {
		if q.APIKey == "" && q.Username == "" && q.Password == "" {
			// The library reports a 403 without credentials as a failed re-login.
			return fmt.Errorf("qbittorrent web api check failed without credentials; "+
				"if WebUI authentication is on, set downloader.qbittorrent.api_key or username and password: %w", err)
		}
		return err
	}
	if strings.TrimSpace(version) == "" {
		return errors.New("qbittorrent web api did not return a version")
	}
	return nil
}

func (q QBittorrent) ResetTask(ctx context.Context, task downloader.DownloadTask) error {
	if task.SourceType() == "http" {
		return httpdl.HTTP{Dir: q.Dir}.ResetTask(ctx, task)
	}
	qbt, err := q.login(ctx)
	if err != nil {
		return err
	}
	taskDir := filepath.Clean(filepath.Join(q.Dir, task.ID))
	tag := qbittorrentTrackingTag(task.ID)
	tagged, err := qbt.GetTorrentsCtx(ctx, qbittorrent.TorrentFilterOptions{Tag: tag})
	if err != nil {
		return err
	}
	all, err := qbt.GetTorrentsCtx(ctx, qbittorrent.TorrentFilterOptions{})
	if err != nil {
		return err
	}
	seen := map[string]struct{}{}
	hashes := make([]string, 0, len(tagged))
	for _, torrent := range append(tagged, all...) {
		if torrent.Hash == "" {
			continue
		}
		if _, ok := seen[torrent.Hash]; ok {
			continue
		}
		if filepath.Clean(torrent.SavePath) != taskDir && !torrentHasTag(torrent.Tags, tag) {
			continue
		}
		seen[torrent.Hash] = struct{}{}
		hashes = append(hashes, torrent.Hash)
	}
	if len(hashes) > 0 {
		if err := qbt.DeleteTorrentsCtx(ctx, hashes, false); err != nil {
			return err
		}
	}
	return os.RemoveAll(taskDir)
}

func (q QBittorrent) RestoreSeed(ctx context.Context, ref downloader.SeedRef) (*downloader.Seed, error) {
	qbt, err := q.login(ctx)
	if err != nil {
		return nil, err
	}
	hash := ref.InfoHash
	if hash == "" {
		hash = ref.ID
	}
	if hash == "" {
		return nil, nil
	}
	torrents, err := qbt.GetTorrentsCtx(ctx, qbittorrent.TorrentFilterOptions{Hashes: []string{hash}})
	if err != nil {
		return nil, err
	}
	if len(torrents) == 0 {
		return nil, nil
	}
	torrent := torrents[0]
	if torrent.Progress < 1 && !(torrent.AmountLeft == 0 && torrent.TotalSize > 0) {
		return nil, nil
	}
	path := ref.Path
	if path == "" {
		path = filepath.Join(q.Dir, ref.TaskID)
	}
	_ = qbt.StartCtx(ctx, []string{torrent.Hash})
	return &downloader.Seed{
		Engine:   "qbittorrent",
		ID:       torrent.Hash,
		InfoHash: torrent.Hash,
		Path:     path,
		Snapshot: q.seedSnapshot(torrent.Hash),
		Cleanup:  q.cleanupSeed(torrent.Hash, path),
	}, nil
}

func (q QBittorrent) InspectTask(ctx context.Context, task downloader.DownloadTask) (downloader.TaskSnapshot, bool, error) {
	if task.SourceType() == "http" {
		return httpdl.HTTP{Dir: q.Dir}.InspectTask(ctx, task)
	}
	qbt, err := q.login(ctx)
	if err != nil {
		return downloader.TaskSnapshot{}, false, err
	}
	torrent, ok, err := q.findTask(ctx, qbt, task)
	if err != nil || !ok {
		return downloader.TaskSnapshot{}, ok, err
	}
	return q.snapshotTask(ctx, qbt, task, torrent)
}

func (q QBittorrent) login(ctx context.Context) (*qbittorrent.Client, error) {
	return q.connect(ctx, 0)
}

// connect builds a client and signs in. An API key skips auth/login; no
// credentials at all suits a qBittorrent without WebUI authentication.
// retryAttempts 0 keeps the library default.
func (q QBittorrent) connect(ctx context.Context, retryAttempts int) (*qbittorrent.Client, error) {
	qbt := qbittorrent.NewClient(qbittorrent.Config{
		Host:          q.URL,
		Username:      q.Username,
		Password:      q.Password,
		APIKey:        q.APIKey,
		Timeout:       10,
		RetryAttempts: retryAttempts,
	})
	if err := qbt.LoginCtx(ctx); err != nil {
		return nil, err
	}
	return qbt, nil
}

func (q QBittorrent) Download(ctx context.Context, task downloader.DownloadTask, progress downloader.ProgressReporter) (downloader.Result, error) {
	if task.SourceType() == "http" {
		return httpdl.HTTP{Dir: q.Dir}.Download(ctx, task, progress)
	}
	taskDir := filepath.Join(q.Dir, task.ID)
	if err := os.MkdirAll(taskDir, 0o755); err != nil {
		return downloader.Result{}, err
	}

	qbt, err := q.login(ctx)
	if err != nil {
		return downloader.Result{}, err
	}

	tag := qbittorrentTrackingTag(task.ID)
	torrent, ok, err := q.findTask(ctx, qbt, task)
	if err != nil {
		return downloader.Result{}, err
	}
	if ok {
		_ = qbt.StartCtx(ctx, []string{torrent.Hash})
		torrent, err = waitQBittorrent(ctx, qbt, tag, progress, q.GeoIP)
		if err != nil {
			return downloader.Result{}, err
		}
		return q.resultFromTorrent(ctx, qbt, task, taskDir, torrent)
	}

	options := q.qbittorrentAddOptions(task, taskDir, tag)
	if _, err := qbt.AddTorrentFromUrlCtx(ctx, task.SourceURI(), options); err != nil {
		return downloader.Result{}, err
	}

	torrent, err = waitQBittorrent(ctx, qbt, tag, progress, q.GeoIP)
	if err != nil {
		return downloader.Result{}, err
	}
	return q.resultFromTorrent(ctx, qbt, task, taskDir, torrent)
}

// TorrentMetadata exports the task's .torrent file from qBittorrent, which
// answers only once the metadata is resolved. A finished download that
// qBittorrent no longer holds is read from the copy kept beside it.
func (q QBittorrent) TorrentMetadata(ctx context.Context, task downloader.DownloadTask) ([]byte, error) {
	taskDir := filepath.Join(q.Dir, task.ID)
	qbt, err := q.login(ctx)
	if err != nil {
		return nil, err
	}
	torrent, ok, err := q.findTask(ctx, qbt, task)
	if err != nil {
		return nil, err
	}
	if !ok {
		return core.ReadMetadata(taskDir, "")
	}
	if strings.EqualFold(string(torrent.State), string(qbittorrent.TorrentStateMetaDl)) || torrent.State == "forcedMetaDL" {
		return nil, downloader.ErrTorrentMetadataPending
	}
	data, err := qbt.ExportTorrentCtx(ctx, torrent.Hash)
	if exportPending(err) {
		return nil, downloader.ErrTorrentMetadataPending
	}
	if err != nil {
		// Not found here means a Web API without torrents/export, since the
		// torrent itself was just found.
		return nil, fmt.Errorf("export torrent metadata: %w", err)
	}
	if len(data) == 0 {
		return nil, downloader.ErrTorrentMetadataPending
	}
	return data, nil
}

// AdoptTorrent takes over a torrent the streaming engine downloaded in full
// (docs/design/torrents.md §14): it is added from its .torrent file at the task
// folder that holds its files, with hash checking skipped because every piece
// was verified on the way in, and under the task's tracking tag, so seeding,
// its limits and its removal are managed here like any task of this engine.
func (q QBittorrent) AdoptTorrent(ctx context.Context, task downloader.DownloadTask, metadata []byte) (*downloader.Seed, error) {
	taskDir := filepath.Join(q.Dir, task.ID)
	qbt, err := q.login(ctx)
	if err != nil {
		return nil, err
	}
	tag := qbittorrentTrackingTag(task.ID)
	torrent, ok, err := q.findTask(ctx, qbt, task)
	if err != nil {
		return nil, err
	}
	if !ok {
		options := q.qbittorrentAddOptions(task, taskDir, tag)
		options["skip_checking"] = "true"
		options["contentLayout"] = string(qbittorrent.ContentLayoutOriginal)
		delete(options, "rename")
		if _, err := qbt.AddTorrentFromMemoryCtx(ctx, metadata, options); err != nil {
			return nil, fmt.Errorf("add torrent to qBittorrent: %w", err)
		}
		if torrent, err = waitForTag(ctx, qbt, tag); err != nil {
			return nil, err
		}
	}
	return &downloader.Seed{
		Engine:   "qbittorrent",
		ID:       torrent.Hash,
		InfoHash: torrent.Hash,
		Path:     taskDir,
		Snapshot: q.seedSnapshot(torrent.Hash),
		Cleanup:  q.cleanupSeed(torrent.Hash, taskDir),
	}, nil
}

// waitForTag waits for a torrent just added under the tag to show up.
func waitForTag(ctx context.Context, qbt *qbittorrent.Client, tag string) (qbittorrent.Torrent, error) {
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	ticker := time.NewTicker(500 * time.Millisecond)
	defer ticker.Stop()
	for {
		torrents, err := qbt.GetTorrentsCtx(ctx, qbittorrent.TorrentFilterOptions{Tag: tag})
		if err == nil && len(torrents) > 0 {
			return torrents[0], nil
		}
		select {
		case <-ctx.Done():
			return qbittorrent.Torrent{}, fmt.Errorf("qBittorrent did not list the adopted torrent: %w", ctx.Err())
		case <-ticker.C:
		}
	}
}

// PrepareTorrentStream switches the task's torrent to sequential download with
// each file's first and last pieces first, so the pieces a player reads from the
// start arrive early (docs/design/torrents.md §14). qBittorrent's Web API only
// toggles both, so each is toggled only while it is off.
func (q QBittorrent) PrepareTorrentStream(ctx context.Context, task downloader.DownloadTask) error {
	qbt, err := q.login(ctx)
	if err != nil {
		return err
	}
	torrent, ok, err := q.findTask(ctx, qbt, task)
	if err != nil || !ok {
		return err
	}
	if !torrent.SequentialDownload {
		if err := qbt.ToggleTorrentSequentialDownloadCtx(ctx, []string{torrent.Hash}); err != nil {
			return fmt.Errorf("toggle sequential download: %w", err)
		}
	}
	if !torrent.FirstLastPiecePrio {
		if err := qbt.ToggleFirstLastPiecePrioCtx(ctx, []string{torrent.Hash}); err != nil {
			return fmt.Errorf("toggle first and last piece priority: %w", err)
		}
	}
	return nil
}

// exportPending is qBittorrent's 409 for a torrent whose metadata it has not
// downloaded yet. The client reports the status only in the message.
func exportPending(err error) bool {
	return err != nil && errors.Is(err, qbittorrent.ErrUnexpectedStatus) && strings.Contains(err.Error(), "status code: 409")
}

// CanExportTorrentMetadata reports whether the Web API has torrents/export, so
// the downloader advertises the fill capability only when it can fill torrents. A
// failed probe is not remembered.
func (q QBittorrent) CanExportTorrentMetadata(ctx context.Context) bool {
	if q.export != nil {
		q.export.mu.Lock()
		defer q.export.mu.Unlock()
		if q.export.known {
			return q.export.ok
		}
	}
	qbt, err := q.login(ctx)
	if err != nil {
		return false
	}
	version, err := qbt.GetWebAPIVersionCtx(ctx)
	if err != nil {
		return false
	}
	ok := webAPIVersionAtLeast(version, exportMinVersion)
	if q.export != nil {
		q.export.known, q.export.ok = true, ok
	}
	return ok
}

func webAPIVersionAtLeast(version string, min [3]int) bool {
	parts := strings.SplitN(strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(version), "v")), ".", 3)
	for i := 0; i < 3; i++ {
		value := 0
		if i < len(parts) {
			digits := parts[i]
			if cut := strings.IndexFunc(digits, func(r rune) bool { return r < '0' || r > '9' }); cut >= 0 {
				digits = digits[:cut]
			}
			n, err := strconv.Atoi(digits)
			if err != nil {
				return false
			}
			value = n
		}
		if value != min[i] {
			return value > min[i]
		}
	}
	return true
}

// keepMetadata saves the .torrent file beside the download before qBittorrent
// forgets the torrent, so a cache upload can still register it.
func keepMetadata(ctx context.Context, qbt *qbittorrent.Client, taskDir string, hash string) {
	if data, err := qbt.ExportTorrentCtx(ctx, hash); err == nil && len(data) > 0 {
		_ = core.SaveMetadata(taskDir, data)
	}
}

func (q QBittorrent) resultFromTorrent(
	ctx context.Context,
	qbt *qbittorrent.Client,
	task downloader.DownloadTask,
	taskDir string,
	torrent qbittorrent.Torrent,
) (downloader.Result, error) {
	result, err := resultFromQBittorrentFiles(ctx, qbt, task, taskDir, torrent)
	if err != nil {
		return downloader.Result{}, err
	}
	if q.RetainSeed {
		result.Seed = &downloader.Seed{
			Engine:   "qbittorrent",
			ID:       torrent.Hash,
			InfoHash: torrent.Hash,
			Path:     taskDir,
			Snapshot: q.seedSnapshot(torrent.Hash),
			Cleanup:  q.cleanupSeed(torrent.Hash, taskDir),
		}
		return result, nil
	}
	keepMetadata(ctx, qbt, taskDir, torrent.Hash)
	_ = qbt.DeleteTorrentsCtx(ctx, []string{torrent.Hash}, false)
	return result, nil
}

func (q QBittorrent) snapshotTask(
	ctx context.Context,
	qbt *qbittorrent.Client,
	task downloader.DownloadTask,
	torrent qbittorrent.Torrent,
) (downloader.TaskSnapshot, bool, error) {
	total := torrent.TotalSize
	if total <= 0 {
		total = torrent.Size
	}
	var totalPtr *int64
	if total > 0 {
		totalPtr = &total
	}
	snapshot := downloader.TaskSnapshot{
		State:      qbittorrentTaskState(torrent),
		Downloaded: torrent.Completed,
		Total:      totalPtr,
		Bps:        torrent.DlSpeed,
		Runtime:    qbittorrentDetail(ctx, qbt, torrent, q.GeoIP),
	}
	if snapshot.State != downloader.TaskStateCompleted {
		return snapshot, true, nil
	}
	result, err := resultFromQBittorrentFiles(ctx, qbt, task, filepath.Join(q.Dir, task.ID), torrent)
	if err != nil {
		return downloader.TaskSnapshot{}, false, err
	}
	if q.RetainSeed {
		result.Seed = &downloader.Seed{
			Engine:   "qbittorrent",
			ID:       torrent.Hash,
			InfoHash: torrent.Hash,
			Path:     filepath.Join(q.Dir, task.ID),
			Snapshot: q.seedSnapshot(torrent.Hash),
			Cleanup:  q.cleanupSeed(torrent.Hash, filepath.Join(q.Dir, task.ID)),
		}
	}
	snapshot.Result = &result
	return snapshot, true, nil
}

func qbittorrentTaskState(torrent qbittorrent.Torrent) downloader.TaskState {
	total := torrent.TotalSize
	if total <= 0 {
		total = torrent.Size
	}
	if torrent.Progress >= 1 || (torrent.AmountLeft == 0 && total > 0) {
		return downloader.TaskStateCompleted
	}
	if isQBittorrentErrorState(torrent.State) {
		return downloader.TaskStateFailed
	}
	return downloader.TaskStateDownloading
}

func (q QBittorrent) findTask(ctx context.Context, qbt *qbittorrent.Client, task downloader.DownloadTask) (qbittorrent.Torrent, bool, error) {
	tag := qbittorrentTrackingTag(task.ID)
	torrents, err := qbt.GetTorrentsCtx(ctx, qbittorrent.TorrentFilterOptions{Tag: tag})
	if err != nil {
		return qbittorrent.Torrent{}, false, err
	}
	if len(torrents) > 0 {
		return torrents[0], true, nil
	}
	taskDir := filepath.Clean(filepath.Join(q.Dir, task.ID))
	torrents, err = qbt.GetTorrentsCtx(ctx, qbittorrent.TorrentFilterOptions{})
	if err != nil {
		return qbittorrent.Torrent{}, false, err
	}
	for _, torrent := range torrents {
		if filepath.Clean(torrent.SavePath) == taskDir {
			return torrent, true, nil
		}
	}
	return qbittorrent.Torrent{}, false, nil
}

func (q QBittorrent) qbittorrentAddOptions(task downloader.DownloadTask, taskDir string, trackingTag string) map[string]string {
	category := "zpan"
	if task.Category() != "" {
		category = task.Category()
	}
	tags := append([]string{trackingTag}, task.Tags()...)
	options := (&qbittorrent.TorrentAddOptions{
		SavePath:           taskDir,
		Category:           category,
		Tags:               strings.Join(tags, ","),
		LimitRatio:         0,
		LimitSeedTime:      0,
		SequentialDownload: false,
	}).Prepare()
	if name := core.RequestedOutputName(task); name != "" {
		options["rename"] = name
	}
	if trackers := core.BTTrackersForQBittorrent(core.BTTrackers(q.BtTrackers)); trackers != "" {
		options["trackers"] = trackers
	}
	return options
}

func qbittorrentTrackingTag(taskID string) string {
	return "ztid=" + taskID
}

func torrentHasTag(tags string, want string) bool {
	for _, tag := range strings.Split(tags, ",") {
		if strings.TrimSpace(tag) == want {
			return true
		}
	}
	return false
}

func (q QBittorrent) cleanupSeed(hash string, localPath string) func(context.Context) error {
	return func(ctx context.Context) error {
		var errs []error
		qbt, err := q.login(ctx)
		if err != nil {
			errs = append(errs, err)
		} else if err := qbt.DeleteTorrentsCtx(ctx, []string{hash}, false); err != nil {
			errs = append(errs, err)
		}
		if err := os.RemoveAll(localPath); err != nil {
			errs = append(errs, err)
		}
		return errors.Join(errs...)
	}
}

func (q QBittorrent) seedSnapshot(hash string) func(context.Context) (downloader.SeedSnapshot, error) {
	return func(ctx context.Context) (downloader.SeedSnapshot, error) {
		qbt, err := q.login(ctx)
		if err != nil {
			return downloader.SeedSnapshot{}, err
		}
		torrents, err := qbt.GetTorrentsCtx(ctx, qbittorrent.TorrentFilterOptions{Hashes: []string{hash}})
		if err != nil {
			return downloader.SeedSnapshot{}, err
		}
		if len(torrents) == 0 {
			return downloader.SeedSnapshot{}, fmt.Errorf("qbittorrent torrent %s not found", hash)
		}
		torrent := torrents[0]
		total := torrent.TotalSize
		if total <= 0 {
			total = torrent.Size
		}
		var totalPtr *int64
		if total > 0 {
			totalPtr = &total
		}
		detail := qbittorrentDetail(ctx, qbt, torrent, q.GeoIP)
		detail.Phase = "seeding"
		return downloader.SeedSnapshot{
			Downloaded: torrent.Completed,
			Total:      totalPtr,
			Bps:        torrent.DlSpeed,
			Runtime:    detail,
		}, nil
	}
}

func waitQBittorrent(
	ctx context.Context,
	qbt *qbittorrent.Client,
	tag string,
	progress downloader.ProgressReporter,
	geoIP geoip.Resolver,
) (qbittorrent.Torrent, error) {
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return qbittorrent.Torrent{}, ctx.Err()
		case <-ticker.C:
			torrents, err := qbt.GetTorrentsCtx(ctx, qbittorrent.TorrentFilterOptions{Tag: tag})
			if err != nil {
				return qbittorrent.Torrent{}, err
			}
			if len(torrents) == 0 {
				continue
			}
			torrent := torrents[0]
			total := torrent.TotalSize
			if total <= 0 {
				total = torrent.Size
			}
			var totalPtr *int64
			if total > 0 {
				totalPtr = &total
			}
			if err := progress(downloader.ProgressUpdate{
				Downloaded: torrent.Completed,
				Total:      totalPtr,
				Bps:        torrent.DlSpeed,
				Runtime:    qbittorrentDetail(ctx, qbt, torrent, geoIP),
			}); err != nil {
				_ = qbt.StopCtx(ctx, []string{torrent.Hash})
				return qbittorrent.Torrent{}, err
			}
			if torrent.Progress >= 1 || (torrent.AmountLeft == 0 && total > 0) {
				return torrent, nil
			}
			if isQBittorrentErrorState(torrent.State) {
				return qbittorrent.Torrent{}, fmt.Errorf("qbittorrent download ended with state %s", torrent.State)
			}
		}
	}
}

func qbittorrentDetail(
	ctx context.Context,
	qbt *qbittorrent.Client,
	torrent qbittorrent.Torrent,
	geoIP geoip.Resolver,
) *downloader.TaskRuntime {
	connections := int64(torrent.NumSeeds + torrent.NumLeechs)
	seeders := torrent.NumSeeds
	leechers := torrent.NumLeechs
	peers := torrent.NumComplete + torrent.NumIncomplete
	uploaded := torrent.Uploaded
	uploadBps := torrent.UpSpeed
	var eta *int64
	if torrent.ETA >= 0 {
		eta = &torrent.ETA
	}
	detail := &downloader.TaskRuntime{
		Engine:      "qbittorrent",
		Phase:       qbittorrentPhase(string(torrent.State)),
		State:       string(torrent.State),
		ETASeconds:  eta,
		Connections: &connections,
		Torrent: &downloader.TorrentRuntime{
			InfoHash: torrent.Hash,
			Name:     torrent.Name,
			Seeders:  &seeders,
			Leechers: &leechers,
			Peers:    &peers,
		},
		Seeding: &downloader.SeedingRuntime{
			UploadedBytes:        &uploaded,
			UploadBytesPerSecond: &uploadBps,
		},
		Trackers: qbittorrentTrackers(ctx, qbt, torrent),
		Peers:    qbittorrentPeers(ctx, qbt, torrent.Hash, geoIP),
		Files:    qbittorrentFiles(ctx, qbt, torrent),
	}
	if detail.Phase == "seeding" {
		detail.ETASeconds = nil
	}
	return detail
}

func qbittorrentPhase(state string) string {
	normalized := strings.ToLower(state)
	switch {
	case strings.Contains(normalized, "meta"):
		return "metadata"
	case strings.Contains(normalized, "up"), strings.Contains(normalized, "seed"):
		return "seeding"
	case strings.Contains(normalized, "error"), strings.Contains(normalized, "missing"):
		return "error"
	case strings.Contains(normalized, "paused"):
		return "downloading"
	case normalized == "uploading":
		return "seeding"
	default:
		return "downloading"
	}
}

func qbittorrentTrackers(ctx context.Context, qbt *qbittorrent.Client, torrent qbittorrent.Torrent) []downloader.Tracker {
	trackers := torrent.Trackers
	if len(trackers) == 0 && torrent.Hash != "" {
		loaded, err := qbt.GetTorrentTrackersCtx(ctx, torrent.Hash)
		if err == nil {
			trackers = loaded
		}
	}
	out := make([]downloader.Tracker, 0, min(len(trackers), 20))
	for _, tracker := range trackers {
		out = append(out, downloader.Tracker{
			URL:      tracker.Url,
			Status:   fmt.Sprint(tracker.Status),
			Peers:    trackerCount(tracker.NumPeers),
			Seeds:    trackerCount(tracker.NumSeeds),
			Leechers: trackerCount(tracker.NumLeechers),
			Message:  tracker.Message,
		})
		if len(out) >= 20 {
			break
		}
	}
	return out
}

// trackerCount is a tracker's count, or nil for the -1 qBittorrent reports
// while it has not heard from the tracker.
func trackerCount(value int) *int64 {
	if value < 0 {
		return nil
	}
	count := int64(value)
	return &count
}

func qbittorrentPeers(ctx context.Context, qbt *qbittorrent.Client, hash string, geoIP geoip.Resolver) []downloader.Peer {
	if hash == "" {
		return nil
	}
	peers, err := qbt.GetTorrentPeersCtx(ctx, hash, 0)
	if err != nil || peers == nil {
		return nil
	}
	out := make([]downloader.Peer, 0, min(len(peers.Peers), 20))
	for address, peer := range peers.Peers {
		progress := peer.Progress
		down := peer.DownSpeed
		up := peer.UpSpeed
		label := address
		if peer.IP != "" && peer.Port > 0 {
			label = fmt.Sprintf("%s:%d", peer.IP, peer.Port)
		}
		item := downloader.Peer{
			Address:     label,
			Client:      peer.Client,
			Progress:    &progress,
			DownloadBps: &down,
			UploadBps:   &up,
		}
		core.ApplyPeerRegion(&item, peer.IP, peer.CountryCode, geoIP)
		out = append(out, item)
		if len(out) >= 20 {
			break
		}
	}
	return out
}

func qbittorrentFiles(ctx context.Context, qbt *qbittorrent.Client, torrent qbittorrent.Torrent) []downloader.File {
	if torrent.Hash == "" {
		return nil
	}
	files, err := qbt.GetFilesInformationCtx(ctx, torrent.Hash)
	if err != nil || files == nil {
		return nil
	}
	out := make([]downloader.File, 0, min(len(*files), 50))
	for _, file := range *files {
		if file.Size <= 0 {
			continue
		}
		completed := int64(float64(file.Size) * float64(file.Progress))
		selected := file.Priority > 0
		out = append(out, downloader.File{
			Path:           core.StripTorrentRoot(file.Name, torrent.Name),
			Size:           file.Size,
			CompletedBytes: &completed,
			Selected:       &selected,
		})
		if len(out) >= 50 {
			break
		}
	}
	return out
}

func resultFromQBittorrentFiles(
	ctx context.Context,
	qbt *qbittorrent.Client,
	task downloader.DownloadTask,
	taskDir string,
	torrent qbittorrent.Torrent,
) (downloader.Result, error) {
	files, err := qbt.GetFilesInformationCtx(ctx, torrent.Hash)
	if err != nil || files == nil {
		return core.ResultFromPath(task, taskDir, torrent.Name)
	}
	downloaded := make([]core.DownloadedFile, 0, len(*files))
	for _, file := range *files {
		if file.Priority == 0 || file.Size <= 0 {
			continue
		}
		abs, rel := core.DownloadedPath(taskDir, file.Name)
		downloaded = append(downloaded, core.DownloadedFile{Path: abs, RelativePath: rel})
	}
	if len(downloaded) == 0 {
		return core.ResultFromPath(task, taskDir, torrent.Name)
	}
	return core.ResultFromDownloadedFiles(task, taskDir, torrent.Name, downloaded)
}

func isQBittorrentErrorState(state qbittorrent.TorrentState) bool {
	value := strings.ToLower(string(state))
	return strings.Contains(value, "error") || strings.Contains(value, "missing")
}
