package client

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/saltbo/zpan/internal/openapi"
)

type Client struct {
	baseURL string
	token   string
	api     *openapi.ClientWithResponses
}

type DownloadTask struct {
	ID      string               `json:"id"`
	Spec    DownloadTaskSpec     `json:"spec"`
	Status  DownloadTaskStatus   `json:"status"`
	Control *DownloadTaskControl `json:"control,omitempty"`
}

type DownloadTaskControl struct {
	Action      string `json:"action"`
	RequestedAt string `json:"requestedAt"`
}

func (t DownloadTask) SourceType() string {
	return t.Spec.Source.Type
}

func (t DownloadTask) SourceURI() string {
	return t.Spec.Source.URI
}

func (t DownloadTask) Name() string {
	return t.Spec.Destination.Name
}

func (t DownloadTask) TargetFolder() string {
	return t.Spec.Destination.Folder
}

func (t DownloadTask) Category() string {
	return t.Spec.Labels.Category
}

func (t DownloadTask) Tags() []string {
	return t.Spec.Labels.Tags
}

func (t DownloadTask) State() string {
	return t.Status.State
}

func (t DownloadTask) Attempt() int {
	return t.Status.Attempt
}

func (t DownloadTask) Runtime() *DownloadTaskRuntime {
	return t.Status.Runtime
}

func (t DownloadTask) UploadToken() string {
	if t.Status.Assignment == nil {
		return ""
	}
	return t.Status.Assignment.UploadToken
}

func (t DownloadTask) DeleteRequested() bool {
	return t.Control != nil && t.Control.Action == "delete"
}

type DownloadTaskSpec struct {
	Source      DownloadTaskSource      `json:"source"`
	Destination DownloadTaskDestination `json:"destination"`
	Labels      DownloadTaskLabels      `json:"labels"`
}

type DownloadTaskSource struct {
	Type string `json:"type"`
	URI  string `json:"uri"`
}

type DownloadTaskDestination struct {
	Folder string `json:"folder"`
	Name   string `json:"name"`
	// ListOnly marks a torrent downloaded for Torrents lists alone (a
	// StremThru add): it writes no drive files.
	ListOnly bool `json:"listOnly,omitempty"`
}

type DownloadTaskLabels struct {
	Category string   `json:"category"`
	Tags     []string `json:"tags"`
}

type DownloadTaskStatus struct {
	State      string                  `json:"state"`
	Attempt    int                     `json:"attempt"`
	Assignment *DownloadTaskAssignment `json:"assignment"`
	Progress   DownloadTaskProgress    `json:"progress"`
	Runtime    *DownloadTaskRuntime    `json:"runtime"`
	Output     *DownloadTaskOutput     `json:"output"`
	Error      *DownloadTaskError      `json:"error"`
}

type DownloadTaskAssignment struct {
	DownloaderID string `json:"downloaderId"`
	AssignedAt   string `json:"assignedAt"`
	UploadToken  string `json:"uploadToken,omitempty"`
}

type DownloadTaskOutput struct {
	ObjectID string `json:"objectId"`
}

type DownloadTaskError struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

type DownloadTaskProgress struct {
	Download DownloadTaskTransferProgress `json:"download"`
	Upload   DownloadTaskTransferProgress `json:"upload"`
}

type DownloadTaskTransferProgress struct {
	Bytes          int64  `json:"bytes"`
	TotalBytes     *int64 `json:"totalBytes"`
	BytesPerSecond int64  `json:"bytesPerSecond"`
}

type DownloadTaskProgressPatch struct {
	Download *DownloadTaskTransferProgress `json:"download,omitempty"`
	Upload   *DownloadTaskTransferProgress `json:"upload,omitempty"`
}

type DownloadTaskRuntime struct {
	Engine      string                      `json:"engine,omitempty"`
	Phase       string                      `json:"phase,omitempty"`
	State       string                      `json:"state,omitempty"`
	Message     string                      `json:"message,omitempty"`
	UpdatedAt   string                      `json:"updatedAt,omitempty"`
	Progress    *DownloadTaskProgress       `json:"progress,omitempty"`
	ETASeconds  *int64                      `json:"etaSeconds,omitempty"`
	Connections *int64                      `json:"connections,omitempty"`
	Torrent     *DownloadTaskTorrentRuntime `json:"torrent,omitempty"`
	Seeding     *DownloadTaskSeedingRuntime `json:"seeding,omitempty"`
	Trackers    []DownloadTaskTracker       `json:"trackers,omitempty"`
	Peers       []DownloadTaskPeer          `json:"peers,omitempty"`
	Files       []DownloadTaskFile          `json:"files,omitempty"`
}

type DownloadTaskTorrentRuntime struct {
	InfoHash string `json:"infoHash,omitempty"`
	Name     string `json:"name,omitempty"`
	Seeders  *int64 `json:"seeders,omitempty"`
	Leechers *int64 `json:"leechers,omitempty"`
	Peers    *int64 `json:"peers,omitempty"`
}

type DownloadTaskSeedingRuntime struct {
	Enabled              *bool    `json:"enabled,omitempty"`
	Active               *bool    `json:"active,omitempty"`
	UploadedBytes        *int64   `json:"uploadedBytes,omitempty"`
	UploadBytesPerSecond *int64   `json:"uploadBytesPerSecond,omitempty"`
	Ratio                *float64 `json:"ratio,omitempty"`
	StartedAt            string   `json:"startedAt,omitempty"`
	ExpiresAt            string   `json:"expiresAt,omitempty"`
}

type DownloadTaskTracker struct {
	URL      string `json:"url"`
	Status   string `json:"status,omitempty"`
	Peers    *int64 `json:"peers,omitempty"`
	Seeds    *int64 `json:"seeds,omitempty"`
	Leechers *int64 `json:"leechers,omitempty"`
	Message  string `json:"message,omitempty"`
}

type DownloadTaskPeer struct {
	Address     string   `json:"address"`
	Client      string   `json:"client,omitempty"`
	CountryCode string   `json:"countryCode,omitempty"`
	RegionCode  string   `json:"regionCode,omitempty"`
	Progress    *float64 `json:"progress,omitempty"`
	DownloadBps *int64   `json:"downloadBps,omitempty"`
	UploadBps   *int64   `json:"uploadBps,omitempty"`
}

type DownloadTaskFile struct {
	Path           string `json:"path"`
	Size           int64  `json:"size"`
	CompletedBytes *int64 `json:"completedBytes,omitempty"`
	Selected       *bool  `json:"selected,omitempty"`
}

type Heartbeat struct {
	Version            string   `json:"version"`
	Hostname           string   `json:"hostname"`
	Platform           string   `json:"platform"`
	Arch               string   `json:"arch"`
	Engine             string   `json:"engine"`
	Capabilities       []string `json:"capabilities"`
	MaxConcurrentTasks int      `json:"maxConcurrentTasks"`
	CurrentTasks       int      `json:"currentTasks"`
	DownloadBps        int64    `json:"downloadBps"`
	UploadBps          int64    `json:"uploadBps"`
	FreeDiskBytes      int64    `json:"freeDiskBytes"`
	WakeConnected      bool     `json:"wakeConnected"`
}

type HeartbeatResult struct {
	Assignments          []DownloadTask
	Controls             []DownloadTask
	NextPollAfterSeconds int
}

type TaskPatch struct {
	Status           string                     `json:"status,omitempty"`
	Progress         *DownloadTaskProgressPatch `json:"progress,omitempty"`
	ErrorMessage     *string                    `json:"errorMessage,omitempty"`
	ResultObjectID   *string                    `json:"resultObjectId,omitempty"`
	Runtime          *DownloadTaskRuntime       `json:"runtime,omitempty"`
	CleanupCompleted bool                       `json:"cleanupCompleted,omitempty"`
	// ScrapeSkippedReason records in the task activity why the download was
	// uploaded without media scraping.
	ScrapeSkippedReason string `json:"scrapeSkippedReason,omitempty"`
	// TorrentInfo is the base64 of the bencoded info dictionary of the
	// torrent the task downloads. It is reported on its own.
	TorrentInfo string `json:"torrentInfo,omitempty"`
}

func (p TaskPatch) State() string {
	return p.Status
}

type ObjectDraft struct {
	ID     string                    `json:"id"`
	Name   string                    `json:"name"`
	Upload *ObjectUploadInstructions `json:"upload,omitempty"`
}

// ObjectUploadInstructions is returned by CreateObject for a file draft. The
// client PUTs each explicit part descriptor, reads the ETag, and posts the
// partNumber+etag records to CompleteObjectUpload.
type ObjectUploadInstructions struct {
	SessionID          string                      `json:"sessionId"`
	UploadID           *string                     `json:"uploadId"`
	Mode               string                      `json:"mode"`
	PartSize           int64                       `json:"partSize"`
	PartCount          int                         `json:"partCount"`
	ExpiresAt          string                      `json:"expiresAt"`
	PresignedExpiresAt string                      `json:"presignedExpiresAt"`
	RequiredHeaders    map[string]string           `json:"requiredHeaders"`
	URLs               []string                    `json:"urls"`
	Parts              []PresignedObjectUploadPart `json:"parts"`
}

type PresignedObjectUploadPart struct {
	PartNumber int               `json:"partNumber"`
	URL        string            `json:"url"`
	ExpiresAt  string            `json:"expiresAt"`
	Headers    map[string]string `json:"headers"`
}

type CompletedObjectUploadPart struct {
	PartNumber int    `json:"partNumber"`
	ETag       string `json:"etag"`
}

const (
	dirTypeFile       = 0
	dirTypeUserFolder = 1
)

type DeviceCode struct {
	DeviceCode              string `json:"device_code"`
	UserCode                string `json:"user_code"`
	VerificationURI         string `json:"verification_uri"`
	VerificationURIComplete string `json:"verification_uri_complete"`
	ExpiresIn               int    `json:"expires_in"`
	Interval                int    `json:"interval"`
}

type DeviceToken struct {
	AccessToken string `json:"access_token"`
	TokenType   string `json:"token_type"`
	ExpiresIn   int    `json:"expires_in"`
	Scope       string `json:"scope"`
}

type CreateDownloaderRequest struct {
	Name      string    `json:"name"`
	Heartbeat Heartbeat `json:"heartbeat"`
}

type CreateDownloaderResponse struct {
	Downloader struct {
		ID string `json:"id"`
	} `json:"downloader"`
	Token string `json:"token"`
}

func New(baseURL, token string) (*Client, error) {
	httpClient := &http.Client{Timeout: 60 * time.Second}
	api, err := openapi.NewClientWithResponses(strings.TrimRight(baseURL, "/"), openapi.WithHTTPClient(httpClient))
	if err != nil {
		return nil, err
	}
	return &Client{
		baseURL: strings.TrimRight(baseURL, "/"),
		token:   token,
		api:     api,
	}, nil
}

func (c *Client) Heartbeat(ctx context.Context, heartbeat Heartbeat) (HeartbeatResult, error) {
	res, err := c.api.RecordDownloaderHeartbeatWithResponse(ctx, heartbeatRequestBody(heartbeat), bearer(c.token))
	if err != nil {
		return HeartbeatResult{}, err
	}
	if err := expectStatus("POST", "/api/downloads/downloaders/me/heartbeats", res.StatusCode(), res.Body, http.StatusOK); err != nil {
		return HeartbeatResult{}, err
	}
	if res.JSON200 == nil {
		return HeartbeatResult{}, fmt.Errorf("POST /api/downloads/downloaders/me/heartbeats failed: empty response")
	}
	assignments, err := downloadTasksFromOpenAPI(res.JSON200.Assignments)
	if err != nil {
		return HeartbeatResult{}, fmt.Errorf("POST /api/downloads/downloaders/me/heartbeats failed: %w", err)
	}
	controls, err := downloadTasksFromOpenAPI(res.JSON200.Controls)
	if err != nil {
		return HeartbeatResult{}, fmt.Errorf("POST /api/downloads/downloaders/me/heartbeats failed: %w", err)
	}
	return HeartbeatResult{
		Assignments:          assignments,
		Controls:             controls,
		NextPollAfterSeconds: res.JSON200.NextPollAfterSeconds,
	}, nil
}

func (c *Client) AssignedTasks(ctx context.Context) ([]DownloadTask, error) {
	return c.assignedTasksByStatuses(ctx, []string{
		"assigned",
		"downloading",
		"interrupted",
		"uploading",
	})
}

func (c *Client) LocalResultTasks(ctx context.Context) ([]DownloadTask, error) {
	return c.assignedTasksByStatuses(ctx, []string{
		"assigned",
		"downloading",
		"interrupted",
		"uploading",
		"pausing",
		"paused",
		"suspended",
		"failed",
	})
}

func (c *Client) AssignedControlTasks(ctx context.Context) ([]DownloadTask, error) {
	return c.assignedTasksByStatuses(ctx, []string{
		"pausing",
		"canceling",
		"suspended",
	})
}

func (c *Client) assignedTasksByStatuses(ctx context.Context, statuses []string) ([]DownloadTask, error) {
	pageSize := 100
	status := strings.Join(statuses, ",")
	var pageToken *string
	var tasks []DownloadTask
	for {
		res, err := c.api.ListDownloaderTasksWithResponse(ctx, &openapi.ListDownloaderTasksParams{
			Status:    &status,
			PageSize:  &pageSize,
			PageToken: pageToken,
		}, bearer(c.token))
		if err != nil {
			return nil, err
		}
		if err := expectStatus("GET", "/api/downloads/downloaders/me/tasks", res.StatusCode(), res.Body, http.StatusOK); err != nil {
			return nil, err
		}
		if res.JSON200 == nil {
			return nil, fmt.Errorf("GET /api/downloads/downloaders/me/tasks failed: empty response")
		}
		pageTasks, err := downloadTasksFromOpenAPI(res.JSON200.Items)
		if err != nil {
			return nil, fmt.Errorf("GET /api/downloads/downloaders/me/tasks failed: %w", err)
		}
		tasks = append(tasks, pageTasks...)
		pageToken = res.JSON200.NextPageToken
		if pageToken == nil {
			return tasks, nil
		}
	}
}

// SeedingTasks returns this downloader's completed tasks whose runtime still
// reports the seeding phase. Used to reconcile stale "seeding" state the server
// kept after a seed was cleaned up without a stopped report.
func (c *Client) SeedingTasks(ctx context.Context) ([]DownloadTask, error) {
	tasks, err := c.assignedTasksByStatuses(ctx, []string{"completed"})
	if err != nil {
		return nil, err
	}
	seeding := make([]DownloadTask, 0)
	for _, task := range tasks {
		if runtime := task.Runtime(); runtime != nil && runtime.Phase == "seeding" {
			seeding = append(seeding, task)
		}
	}
	return seeding, nil
}

func (c *Client) RequestDeviceCode(ctx context.Context) (DeviceCode, error) {
	scope := "downloader:register"
	res, err := c.api.CreateDeviceAuthorizationWithResponse(ctx, openapi.CreateDeviceAuthorizationJSONRequestBody{
		ClientId: "zpan-cli",
		Scope:    &scope,
	})
	if err != nil {
		return DeviceCode{}, err
	}
	if err := expectStatus("POST", "/api/auth/device/code", res.StatusCode(), res.Body, http.StatusOK); err != nil {
		return DeviceCode{}, err
	}
	if res.JSON200 == nil {
		return DeviceCode{}, fmt.Errorf("POST /api/auth/device/code failed: empty response")
	}
	return DeviceCode{
		DeviceCode:              derefString(res.JSON200.DeviceCode),
		UserCode:                derefString(res.JSON200.UserCode),
		VerificationURI:         derefString(res.JSON200.VerificationUri),
		VerificationURIComplete: derefString(res.JSON200.VerificationUriComplete),
		ExpiresIn:               derefFloatToInt(res.JSON200.ExpiresIn),
		Interval:                derefFloatToInt(res.JSON200.Interval),
	}, nil
}

func (c *Client) PollDeviceToken(ctx context.Context, deviceCode string) (DeviceToken, error) {
	res, err := c.api.CreateDeviceAccessTokenWithResponse(ctx, openapi.CreateDeviceAccessTokenJSONRequestBody{
		GrantType:  "urn:ietf:params:oauth:grant-type:device_code",
		DeviceCode: deviceCode,
		ClientId:   "zpan-cli",
	})
	if err != nil {
		return DeviceToken{}, err
	}
	if err := expectStatus("POST", "/api/auth/device/token", res.StatusCode(), res.Body, http.StatusOK); err != nil {
		return DeviceToken{}, err
	}
	if res.JSON200 == nil {
		return DeviceToken{}, fmt.Errorf("POST /api/auth/device/token failed: empty response")
	}
	return DeviceToken{
		AccessToken: res.JSON200.AccessToken,
		TokenType:   res.JSON200.TokenType,
		ExpiresIn:   res.JSON200.ExpiresIn,
		Scope:       derefString(res.JSON200.Scope),
	}, nil
}

func (c *Client) CreateDownloader(ctx context.Context, accessToken string, req CreateDownloaderRequest) (CreateDownloaderResponse, error) {
	res, err := c.api.CreateDownloaderWithResponse(ctx, createDownloaderRequestBody(req), bearer(accessToken))
	if err != nil {
		return CreateDownloaderResponse{}, err
	}
	if err := expectStatus("POST", "/api/downloads/downloaders", res.StatusCode(), res.Body, http.StatusCreated); err != nil {
		return CreateDownloaderResponse{}, err
	}
	if res.JSON201 == nil {
		return CreateDownloaderResponse{}, fmt.Errorf("POST /api/admin/downloaders failed: empty response")
	}
	out := CreateDownloaderResponse{Token: res.JSON201.Token}
	out.Downloader.ID = res.JSON201.Downloader.Id
	return out, nil
}

func heartbeatRequestBody(heartbeat Heartbeat) openapi.RecordDownloaderHeartbeatJSONRequestBody {
	return openapi.RecordDownloaderHeartbeatJSONRequestBody{
		Arch:               heartbeat.Arch,
		Capabilities:       heartbeat.Capabilities,
		CurrentTasks:       heartbeat.CurrentTasks,
		DownloadBps:        &heartbeat.DownloadBps,
		Engine:             openapi.RecordDownloaderHeartbeatJSONBodyEngine(heartbeat.Engine),
		FreeDiskBytes:      &heartbeat.FreeDiskBytes,
		Hostname:           heartbeat.Hostname,
		MaxConcurrentTasks: heartbeat.MaxConcurrentTasks,
		Platform:           heartbeat.Platform,
		UploadBps:          &heartbeat.UploadBps,
		Version:            heartbeat.Version,
		WakeConnected:      &heartbeat.WakeConnected,
	}
}

func createDownloaderRequestBody(req CreateDownloaderRequest) openapi.CreateDownloaderJSONRequestBody {
	return openapi.CreateDownloaderJSONRequestBody{
		Name: req.Name,
		Heartbeat: struct {
			Arch               string                                          `json:"arch"`
			Capabilities       []string                                        `json:"capabilities"`
			CurrentTasks       int                                             `json:"currentTasks"`
			DownloadBps        *int64                                          `json:"downloadBps,omitempty"`
			Engine             openapi.CreateDownloaderJSONBodyHeartbeatEngine `json:"engine"`
			FreeDiskBytes      *int64                                          `json:"freeDiskBytes,omitempty"`
			Hostname           string                                          `json:"hostname"`
			MaxConcurrentTasks int                                             `json:"maxConcurrentTasks"`
			Platform           string                                          `json:"platform"`
			UploadBps          *int64                                          `json:"uploadBps,omitempty"`
			Version            string                                          `json:"version"`
			WakeConnected      *bool                                           `json:"wakeConnected,omitempty"`
		}{
			Arch:               req.Heartbeat.Arch,
			Capabilities:       req.Heartbeat.Capabilities,
			CurrentTasks:       req.Heartbeat.CurrentTasks,
			DownloadBps:        &req.Heartbeat.DownloadBps,
			Engine:             openapi.CreateDownloaderJSONBodyHeartbeatEngine(req.Heartbeat.Engine),
			FreeDiskBytes:      &req.Heartbeat.FreeDiskBytes,
			Hostname:           req.Heartbeat.Hostname,
			MaxConcurrentTasks: req.Heartbeat.MaxConcurrentTasks,
			Platform:           req.Heartbeat.Platform,
			UploadBps:          &req.Heartbeat.UploadBps,
			Version:            req.Heartbeat.Version,
		},
	}
}

func taskPatchRequestBody(patch TaskPatch) (openapi.UpdateDownloadTaskJSONRequestBody, error) {
	data, err := json.Marshal(patch)
	if err != nil {
		return openapi.UpdateDownloadTaskJSONRequestBody{}, err
	}
	var body openapi.UpdateDownloadTaskJSONRequestBody
	if err := json.Unmarshal(data, &body); err != nil {
		return openapi.UpdateDownloadTaskJSONRequestBody{}, err
	}
	return body, nil
}

func downloadTaskFromOpenAPI(value any) (DownloadTask, error) {
	data, err := json.Marshal(value)
	if err != nil {
		return DownloadTask{}, err
	}
	var task DownloadTask
	if err := json.Unmarshal(data, &task); err != nil {
		return DownloadTask{}, err
	}
	return task, nil
}

func downloadTasksFromOpenAPI(values any) ([]DownloadTask, error) {
	data, err := json.Marshal(values)
	if err != nil {
		return nil, err
	}
	var tasks []DownloadTask
	if err := json.Unmarshal(data, &tasks); err != nil {
		return nil, err
	}
	return tasks, nil
}

func (c *Client) UpdateTask(ctx context.Context, id string, patch TaskPatch) (DownloadTask, error) {
	body, err := taskPatchRequestBody(patch)
	if err != nil {
		return DownloadTask{}, err
	}
	res, err := c.api.UpdateDownloadTaskWithResponse(ctx, id, body, bearer(c.token))
	if err != nil {
		return DownloadTask{}, err
	}
	if err := expectStatus("PATCH", "/api/downloads/tasks/"+id, res.StatusCode(), res.Body, http.StatusOK); err != nil {
		return DownloadTask{}, err
	}
	if res.JSON200 == nil {
		return DownloadTask{}, fmt.Errorf("PATCH /api/downloads/tasks/%s failed: empty response", id)
	}
	task, err := downloadTaskFromOpenAPI(*res.JSON200)
	if err != nil {
		return DownloadTask{}, fmt.Errorf("PATCH /api/downloads/tasks/%s failed: %w", id, err)
	}
	return task, nil
}

// OnConflict is what the server does when the parent already holds a live
// entry of that name: Rename gives the new entry a free name, Fail answers 409.
type OnConflict string

const (
	OnConflictRename OnConflict = "rename"
	OnConflictFail   OnConflict = "fail"
)

// CreateObject creates a file. torrentPath, when not empty, is the file's path
// inside the torrent the task downloads: the server then stores it once on the
// instance as that file of the torrent.
func (c *Client) CreateObject(ctx context.Context, token string, name string, size int64, parent string, onConflict OnConflict, torrentPath string) (ObjectDraft, error) {
	return c.createMatter(ctx, token, name, "application/octet-stream", size, parent, dirTypeFile, onConflict, torrentPath)
}

func (c *Client) CreateFolder(ctx context.Context, token string, name string, parent string, onConflict OnConflict) (ObjectDraft, error) {
	return c.createMatter(ctx, token, name, "folder", 0, parent, dirTypeUserFolder, onConflict, "")
}

// ObjectEntry is a live entry found in a folder.
type ObjectEntry struct {
	ID       string
	Name     string
	IsFolder bool
}

// FindObject looks up the live entry named name in parent, comparing names
// case-insensitively like the server does. found is false when there is none.
func (c *Client) FindObject(ctx context.Context, token string, parent string, name string) (ObjectEntry, bool, error) {
	pageSize := 1
	res, err := c.api.ListObjectsWithResponse(ctx, &openapi.ListObjectsParams{
		Parent:   &parent,
		Name:     &name,
		PageSize: &pageSize,
	}, bearer(token))
	if err != nil {
		return ObjectEntry{}, false, err
	}
	if err := expectStatus("GET", "/api/objects", res.StatusCode(), res.Body, http.StatusOK); err != nil {
		return ObjectEntry{}, false, err
	}
	if res.JSON200 == nil {
		return ObjectEntry{}, false, fmt.Errorf("GET /api/objects failed: empty response")
	}
	if len(res.JSON200.Items) == 0 {
		return ObjectEntry{}, false, nil
	}
	item := res.JSON200.Items[0]
	return ObjectEntry{
		ID:       item.Id,
		Name:     item.Name,
		IsFolder: item.Dirtype != nil && *item.Dirtype != dirTypeFile,
	}, true, nil
}

// PutMediaMetadata sets the object's `media` file metadata.
func (c *Client) PutMediaMetadata(ctx context.Context, token string, id string, media any) error {
	body, err := json.Marshal(media)
	if err != nil {
		return err
	}
	res, err := c.api.ReplaceObjectMediaMetadataWithBodyWithResponse(ctx, id, "application/json", bytes.NewReader(body), bearer(token))
	if err != nil {
		return err
	}
	return expectStatus("PUT", "/api/objects/"+id+"/metadata/media", res.StatusCode(), res.Body, http.StatusOK)
}

func (c *Client) createMatter(
	ctx context.Context,
	token string,
	name string,
	contentType string,
	size int64,
	parent string,
	dirtype int,
	conflict OnConflict,
	torrentPath string,
) (ObjectDraft, error) {
	sizeInt := int(size)
	onConflict := openapi.CreateObjectJSONBodyOnConflict(conflict)
	body := openapi.CreateObjectJSONRequestBody{
		Name:       name,
		Type:       &contentType,
		Size:       &sizeInt,
		Parent:     &parent,
		Dirtype:    &dirtype,
		OnConflict: &onConflict,
	}
	if torrentPath != "" {
		body.TorrentPath = &torrentPath
	}
	res, err := c.api.CreateObjectWithResponse(ctx, body, bearer(token))
	if err != nil {
		return ObjectDraft{}, err
	}
	if err := expectStatus("POST", "/api/objects", res.StatusCode(), res.Body, http.StatusOK, http.StatusCreated); err != nil {
		return ObjectDraft{}, err
	}
	if res.JSON201 != nil {
		draft := ObjectDraft{ID: res.JSON201.Id, Name: res.JSON201.Name}
		if u := res.JSON201.Upload; u != nil {
			draft.Upload = &ObjectUploadInstructions{
				SessionID:          u.SessionId,
				UploadID:           u.UploadId,
				Mode:               string(u.Mode),
				PartSize:           int64(u.PartSize),
				PartCount:          u.PartCount,
				ExpiresAt:          u.ExpiresAt,
				PresignedExpiresAt: u.PresignedExpiresAt,
				RequiredHeaders:    u.RequiredHeaders,
				URLs:               append([]string(nil), u.Urls...),
				Parts:              make([]PresignedObjectUploadPart, 0, len(u.Parts)),
			}
			for _, part := range u.Parts {
				draft.Upload.Parts = append(draft.Upload.Parts, PresignedObjectUploadPart{
					PartNumber: part.PartNumber,
					URL:        part.Url,
					ExpiresAt:  part.ExpiresAt,
					Headers:    part.Headers,
				})
			}
		}
		return draft, nil
	}
	return ObjectDraft{}, fmt.Errorf("POST /api/objects failed: empty response")
}

func (c *Client) PresignObjectUploadParts(ctx context.Context, token string, id string, sessionID string, partNumbers []int) ([]PresignedObjectUploadPart, error) {
	res, err := c.api.PresignObjectUploadPartsWithResponse(ctx, id, sessionID, openapi.PresignObjectUploadPartsJSONRequestBody{
		PartNumbers: partNumbers,
	}, bearer(token))
	if err != nil {
		return nil, err
	}
	path := "/api/objects/" + id + "/uploads/" + sessionID + "/parts"
	if err := expectStatus("POST", path, res.StatusCode(), res.Body, http.StatusOK); err != nil {
		return nil, err
	}
	if res.JSON200 == nil {
		return nil, fmt.Errorf("POST %s failed: empty response", path)
	}
	parts := make([]PresignedObjectUploadPart, 0, len(res.JSON200.Parts))
	for _, part := range res.JSON200.Parts {
		parts = append(parts, PresignedObjectUploadPart{
			PartNumber: part.PartNumber,
			URL:        part.Url,
			ExpiresAt:  part.ExpiresAt,
			Headers:    part.Headers,
		})
	}
	return parts, nil
}

// CompleteObjectUpload finalizes an upload and returns the live object, whose
// name is the one the server gave it.
func (c *Client) CompleteObjectUpload(ctx context.Context, token string, id string, sessionID string, parts []CompletedObjectUploadPart) (ObjectDraft, error) {
	body := openapi.CompleteObjectUploadJSONRequestBody{
		Parts: make([]struct {
			Etag       string `json:"etag"`
			PartNumber int    `json:"partNumber"`
		}, 0, len(parts)),
	}
	for _, part := range parts {
		body.Parts = append(body.Parts, struct {
			Etag       string `json:"etag"`
			PartNumber int    `json:"partNumber"`
		}{Etag: part.ETag, PartNumber: part.PartNumber})
	}
	res, err := c.api.CompleteObjectUploadWithResponse(ctx, id, sessionID, body, bearer(token))
	if err != nil {
		return ObjectDraft{}, err
	}
	path := "/api/objects/" + id + "/uploads/" + sessionID + "/completions"
	if err := expectStatus("POST", path, res.StatusCode(), res.Body, http.StatusOK); err != nil {
		return ObjectDraft{}, err
	}
	if res.JSON200 == nil {
		return ObjectDraft{}, fmt.Errorf("POST %s failed: empty response", path)
	}
	return ObjectDraft{ID: res.JSON200.Id, Name: res.JSON200.Name}, nil
}

func (c *Client) AbortObjectUploadSession(ctx context.Context, token string, id string, sessionID string) error {
	res, err := c.api.AbortObjectUploadWithResponse(ctx, id, sessionID, nil, bearer(token))
	if err != nil {
		return err
	}
	return expectStatus("DELETE", "/api/objects/"+id+"/uploads/"+sessionID, res.StatusCode(), res.Body, http.StatusNoContent)
}

func (c *Client) DeleteObject(ctx context.Context, token string, id string) error {
	res, err := c.api.DeleteObjectWithResponse(ctx, id, bearer(token))
	if err != nil {
		return err
	}
	return expectStatus("DELETE", "/api/objects/"+id, res.StatusCode(), res.Body, http.StatusNoContent)
}

func derefString(value *string) string {
	if value == nil {
		return ""
	}
	return *value
}

// better-auth's device/code schema types expires_in/interval as `number` and
// leaves them optional, so the generated client surfaces them as *float32.
// They are always whole-second integers at runtime.
func derefFloatToInt(value *float32) int {
	if value == nil {
		return 0
	}
	return int(*value)
}

func bearer(token string) openapi.RequestEditorFn {
	return func(ctx context.Context, req *http.Request) error {
		if token != "" {
			req.Header.Set("Authorization", "Bearer "+token)
		}
		return nil
	}
}

// StatusError is an API response with an unexpected status.
type StatusError struct {
	Method  string
	Path    string
	Status  int
	Message string
}

func (e *StatusError) Error() string {
	return fmt.Sprintf("%s %s failed: %s: %s", e.Method, e.Path, http.StatusText(e.Status), e.Message)
}

// IsConflict reports whether err is a 409 from the API.
func IsConflict(err error) bool {
	return IsStatus(err, http.StatusConflict)
}

// IsStatus reports whether err is an API response with the status.
func IsStatus(err error, status int) bool {
	var statusErr *StatusError
	return errors.As(err, &statusErr) && statusErr.Status == status
}

func expectStatus(method string, path string, actual int, body []byte, expected ...int) error {
	for _, status := range expected {
		if actual == status {
			return nil
		}
	}
	return &StatusError{Method: method, Path: path, Status: actual, Message: responseError(body)}
}

func responseError(body []byte) string {
	if len(body) == 0 {
		return "empty response body"
	}
	var problem struct {
		Error string `json:"error"`
	}
	if err := json.Unmarshal(body, &problem); err == nil && problem.Error != "" {
		return problem.Error
	}
	return strings.TrimSpace(string(body))
}

// TorrentStreamState is what to upload for streaming the torrent a task fills
// (docs/design/torrents.md §14).
type TorrentStreamState struct {
	PieceLength    int64
	PieceCount     int
	ReadaheadBytes int64
	MaxChunkBytes  int64
	// Wants are the pieces players wait for or read from, the most recently
	// wanted first.
	Wants []int
	// Chunks are the piece ranges already stored.
	Chunks []TorrentStreamChunk
}

// TorrentStreamChunk is pieces [FirstPiece, FirstPiece+PieceCount).
type TorrentStreamChunk struct {
	FirstPiece int
	PieceCount int
}

// TorrentStreamState asks what to upload for streaming the task's torrent. A
// 409 means the task no longer fills a downloading torrent.
func (c *Client) TorrentStreamState(ctx context.Context, taskID string) (TorrentStreamState, error) {
	path := "/api/downloads/tasks/" + taskID + "/torrent-stream"
	res, err := c.api.GetDownloadTaskTorrentStreamWithResponse(ctx, taskID, bearer(c.token))
	if err != nil {
		return TorrentStreamState{}, err
	}
	if err := expectStatus("GET", path, res.StatusCode(), res.Body, http.StatusOK); err != nil {
		return TorrentStreamState{}, err
	}
	if res.JSON200 == nil {
		return TorrentStreamState{}, fmt.Errorf("GET %s failed: empty response", path)
	}
	out := TorrentStreamState{
		PieceLength:    int64(res.JSON200.PieceLength),
		PieceCount:     res.JSON200.PieceCount,
		ReadaheadBytes: int64(res.JSON200.ReadaheadBytes),
		MaxChunkBytes:  int64(res.JSON200.MaxChunkBytes),
		Wants:          res.JSON200.Wants,
	}
	for _, chunk := range res.JSON200.Chunks {
		out.Chunks = append(out.Chunks, TorrentStreamChunk{FirstPiece: chunk.FirstPiece, PieceCount: chunk.PieceCount})
	}
	return out, nil
}

// PutTorrentStreamChunk uploads the torrent's bytes of whole pieces from
// firstPiece on. The server checks every piece before it stores them.
func (c *Client) PutTorrentStreamChunk(ctx context.Context, taskID string, firstPiece int, data []byte) error {
	path := fmt.Sprintf("/api/downloads/tasks/%s/torrent-stream/chunks/%d", taskID, firstPiece)
	res, err := c.api.PutDownloadTaskTorrentStreamChunkWithBodyWithResponse(
		ctx, taskID, firstPiece, "application/octet-stream", bytes.NewReader(data), bearer(c.token),
	)
	if err != nil {
		return err
	}
	return expectStatus("PUT", path, res.StatusCode(), res.Body, http.StatusCreated)
}
