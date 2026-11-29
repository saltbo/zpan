package downloader

import (
	"context"
	"errors"
	"time"

	"github.com/saltbo/zpan/pkg/geoip"
)

type Config struct {
	Engine       string
	DownloadDir  string
	StateDir     string
	BTListenPort int
	// BTTrackers, trackers separated by commas or new lines, replaces the list
	// BTTrackerListURL serves; every engine adds them to each torrent.
	BTTrackers             string
	BTTrackerListURL       string
	StreamEnabled          bool
	StreamListenPort       int
	StreamDownloadLimit    int64
	StreamUploadLimit      int64
	MaxConcurrentDownloads int
	SeedEnabled            bool
	SeedDuration           time.Duration
	SeedRatio              float64
	Aria2                  Aria2Config
	QBittorrent            QBittorrentConfig
	GeoIP                  geoip.Resolver
}

type Aria2Config struct {
	URL        string
	Secret     string
	Configured bool
}

type QBittorrentConfig struct {
	URL        string
	Username   string
	Password   string
	APIKey     string
	Configured bool
}

type DownloadTask struct {
	ID          string
	Source      Source
	Destination Destination
	Labels      Labels
	Status      Status
}

func (r DownloadTask) SourceType() string {
	return r.Source.Type
}

func (r DownloadTask) SourceURI() string {
	return r.Source.URI
}

func (r DownloadTask) Name() string {
	return r.Destination.Name
}

func (r DownloadTask) Category() string {
	return r.Labels.Category
}

func (r DownloadTask) Tags() []string {
	return r.Labels.Tags
}

func (r DownloadTask) State() string {
	return r.Status.State
}

func (r DownloadTask) Runtime() *TaskRuntime {
	return r.Status.Runtime
}

type Source struct {
	Type string
	URI  string
}

type Destination struct {
	Name string
	// ListOnly marks a torrent downloaded for Torrents lists alone (a
	// StremThru add), which the streaming engine runs where there is one.
	ListOnly bool
}

type Labels struct {
	Category string
	Tags     []string
}

type Status struct {
	State    string
	Progress TaskProgress
	Runtime  *TaskRuntime
}

type TaskProgress struct {
	Download TransferProgress
}

type TransferProgress struct {
	Bytes      int64
	TotalBytes *int64
	Bps        int64
}

type Result struct {
	Path  string
	Name  string
	Size  int64
	IsDir bool
	Seed  *Seed
	// Plan, when a processor set one, is uploaded instead of Path.
	Plan *UploadPlan
	// TorrentPaths maps each local file of a reported torrent to its path
	// inside the torrent; each is uploaded with that torrentPath.
	TorrentPaths map[string]string
}

// UploadPlan lays a download out under one folder in the task's target
// folder. A processor builds it; the downloaded files stay where they are.
type UploadPlan struct {
	// Folder is looked up by name in the target folder and created when
	// absent, and so is every folder inside it.
	Folder string
	Files  []PlannedFile
}

// PlannedFile is one local file to upload. Path is slash-separated, relative
// to the plan's folder.
type PlannedFile struct {
	LocalPath string
	Path      string
	Size      int64
	Video     bool
	// Sidecar is set for a file named after a video: it takes the name the
	// video was given, and a live entry already at its path wins.
	Sidecar *PlannedSidecar
	// Keep is set for a file of the plan's folder such as tvshow.nfo: it keeps
	// its name, and a live entry already at its path wins.
	Keep bool
}

type PlannedSidecar struct {
	// Video is the Path of the video it belongs to.
	Video  string
	Suffix string
}

type Seed struct {
	Engine   string
	ID       string
	InfoHash string
	Path     string
	Snapshot func(context.Context) (SeedSnapshot, error)
	Cleanup  func(context.Context) error
}

type SeedRef struct {
	TaskID   string
	Engine   string
	ID       string
	InfoHash string
	Path     string
}

type SeedSnapshot struct {
	Downloaded int64
	Total      *int64
	Bps        int64
	Runtime    *TaskRuntime
}

type ProgressUpdate struct {
	Downloaded int64
	Total      *int64
	Bps        int64
	Runtime    *TaskRuntime
}

type ProgressReporter func(ProgressUpdate) error

type TaskRuntime struct {
	Engine      string
	Phase       string
	State       string
	Message     string
	UpdatedAt   string
	Progress    *RuntimeProgress
	ETASeconds  *int64
	Connections *int64
	Torrent     *TorrentRuntime
	Seeding     *SeedingRuntime
	Trackers    []Tracker
	Peers       []Peer
	Files       []File
}

type RuntimeProgress struct {
	Download TransferProgress
	Upload   TransferProgress
}

type TorrentRuntime struct {
	InfoHash string
	Name     string
	Seeders  *int64
	Leechers *int64
	Peers    *int64
}

type SeedingRuntime struct {
	Enabled              *bool
	Active               *bool
	UploadedBytes        *int64
	UploadBytesPerSecond *int64
	Ratio                *float64
	StartedAt            string
	ExpiresAt            string
}

type Tracker struct {
	URL      string
	Status   string
	Peers    *int64
	Seeds    *int64
	Leechers *int64
	Message  string
}

type Peer struct {
	Address     string
	Client      string
	CountryCode string
	RegionCode  string
	Progress    *float64
	DownloadBps *int64
	UploadBps   *int64
}

type File struct {
	Path           string
	Size           int64
	CompletedBytes *int64
	Selected       *bool
}

type TaskState string

const (
	TaskStateDownloading TaskState = "downloading"
	TaskStateCompleted   TaskState = "completed"
	TaskStateFailed      TaskState = "failed"
)

type TaskSnapshot struct {
	State      TaskState
	Downloaded int64
	Total      *int64
	Bps        int64
	Runtime    *TaskRuntime
	Result     *Result
	Error      string
}

type Capabilities struct {
	SourceTypes []string
}

type Downloader interface {
	Name() string
	Capabilities() Capabilities
	Start(ctx context.Context) error
	Stop(ctx context.Context) error
	Check(ctx context.Context) error
	InspectTask(ctx context.Context, task DownloadTask) (TaskSnapshot, bool, error)
	Download(ctx context.Context, task DownloadTask, progress ProgressReporter) (Result, error)
}

// ErrTorrentMetadataPending means the engine has not resolved the torrent's
// metadata yet, as for a magnet still fetching it from peers.
// ErrEngineRejectedCredentials is returned by Check when the engine refuses the
// configured credentials. Retrying cannot help, and repeated failed logins can
// get the downloader banned, so the startup wait stops at once.
var ErrEngineRejectedCredentials = errors.New("engine rejected the configured credentials")

var ErrTorrentMetadataPending = errors.New("torrent metadata is not resolved yet")

// TorrentMetadataSource is an engine that can hand over a torrent task's
// .torrent file, during the download and after it finished. A downloader whose
// engine is one reports the torrent fill capability.
type TorrentMetadataSource interface {
	TorrentMetadata(ctx context.Context, task DownloadTask) ([]byte, error)
}

// TorrentMetadataExportProbe is a TorrentMetadataSource whose engine may lack
// the export, such as a qBittorrent older than 4.5; it says whether it has it.
type TorrentMetadataExportProbe interface {
	CanExportTorrentMetadata(ctx context.Context) bool
}

// TorrentStreamCapability is reported by a downloader that uploads a torrent's
// pieces for streaming while it downloads (docs/design/torrents.md §14).
const TorrentStreamCapability = "torrent_stream"

// TorrentPieceSource hands over the verified pieces of a torrent a task is
// downloading, so they are uploaded for streaming (docs/design/torrents.md §14).
type TorrentPieceSource interface {
	// Want tells the engine the pieces players wait for or read from, the most
	// recently wanted first, and how many bytes past each to fetch first. Each
	// call replaces the last.
	Want(pieces []int, readahead int64)
	// ReadPiece returns the piece once the engine holds it verified.
	ReadPiece(ctx context.Context, piece int) ([]byte, bool)
}

// TorrentStreamEngine is an engine that serves a running task's pieces itself:
// it downloads them in the order players want and verifies them.
type TorrentStreamEngine interface {
	PieceSource(task DownloadTask) (TorrentPieceSource, bool)
}

// TorrentAdopter is an engine that takes over a torrent another engine
// downloaded in full, from its .torrent file and the task folder holding its
// files, and seeds it as its own task. The seed it returns is managed like any.
type TorrentAdopter interface {
	AdoptTorrent(ctx context.Context, task DownloadTask, metadata []byte) (*Seed, error)
}

// AdopterAware is an engine that hands finished torrents to an adopter.
type AdopterAware interface {
	SetAdopter(TorrentAdopter)
}

var streamEngine func(Config) (Downloader, error)

// RegisterStreamEngine registers the built-in streaming engine, which runs
// StremThru adds next to the configured BitTorrent engine.
func RegisterStreamEngine(new func(Config) (Downloader, error)) {
	streamEngine = new
}

// TorrentStreamPreparer is an engine that can download a torrent in order, from
// its first pieces on and with each file's first and last pieces early, so the
// pieces players want arrive first.
type TorrentStreamPreparer interface {
	PrepareTorrentStream(ctx context.Context, task DownloadTask) error
}

type TaskResetter interface {
	ResetTask(ctx context.Context, task DownloadTask) error
}

type SeedRestorer interface {
	RestoreSeed(ctx context.Context, ref SeedRef) (*Seed, error)
}

// SeedLister enumerates every torrent the downloader is currently seeding,
// including ones the worker is no longer tracking. The worker uses this to
// reconcile orphaned seeds so they cannot occupy runtime slots forever.
type SeedLister interface {
	ListSeeds(ctx context.Context) ([]Seed, error)
}
