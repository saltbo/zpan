package aria2

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/anacrolix/torrent/bencode"
	"github.com/anacrolix/torrent/metainfo"
	"github.com/gorilla/websocket"
	"github.com/saltbo/zpan/internal/downloader"
)

// fakeRPC is an aria2 JSON-RPC endpoint over websocket that knows no task
// until one is added, and records every call.
type fakeRPC struct {
	mu      sync.Mutex
	calls   []rpcCall
	added   string
	failAdd bool
}

type rpcCall struct {
	Method string            `json:"method"`
	Params []json.RawMessage `json:"params"`
}

func (f *fakeRPC) serve(t *testing.T) string {
	upgrader := websocket.Upgrader{}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer conn.Close()
		for {
			var req struct {
				rpcCall
				ID json.RawMessage `json:"id"`
			}
			if err := conn.ReadJSON(&req); err != nil {
				return
			}
			result, rpcErr := f.answer(req.rpcCall)
			res := map[string]any{"jsonrpc": "2.0", "id": req.ID}
			if rpcErr != "" {
				res["error"] = map[string]any{"code": 1, "message": rpcErr}
			} else {
				res["result"] = result
			}
			if err := conn.WriteJSON(res); err != nil {
				return
			}
		}
	}))
	t.Cleanup(server.Close)
	return "ws" + strings.TrimPrefix(server.URL, "http") + "/jsonrpc"
}

func (f *fakeRPC) answer(call rpcCall) (any, string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls = append(f.calls, call)
	switch call.Method {
	case "aria2.tellStatus":
		var gid string
		_ = json.Unmarshal(call.Params[0], &gid)
		if gid != f.added {
			return nil, "GID " + gid + " is not found"
		}
		return map[string]any{"gid": gid, "status": "active", "infoHash": "ABCDEF", "totalLength": "8", "completedLength": "8"}, ""
	case "aria2.tellActive", "aria2.tellWaiting", "aria2.tellStopped":
		return []any{}, ""
	case "aria2.addTorrent":
		if f.failAdd {
			return nil, "add failed"
		}
		var options map[string]string
		_ = json.Unmarshal(call.Params[2], &options)
		f.added = options["gid"]
		return f.added, ""
	}
	return nil, "unexpected method " + call.Method
}

func (f *fakeRPC) call(method string) (rpcCall, bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, call := range f.calls {
		if call.Method == method {
			return call, true
		}
	}
	return rpcCall{}, false
}

func stremThruTask(id string) downloader.DownloadTask {
	return downloader.DownloadTask{
		ID:          id,
		Source:      downloader.Source{Type: "magnet", URI: "magnet:?xt=urn:btih:abcdef"},
		Destination: downloader.Destination{ListOnly: true},
	}
}

// [spec: torrents/stream-engine-hands-over-to-aria2]
func TestAria2TakesOverAFinishedTorrentAgainstItsFiles(t *testing.T) {
	rpc := &fakeRPC{}
	dir := t.TempDir()
	engine, err := New(downloader.Config{
		DownloadDir:  dir,
		SeedEnabled:  true,
		SeedDuration: 2 * time.Hour,
		SeedRatio:    1.5,
		Aria2:        downloader.Aria2Config{Configured: true, URL: rpc.serve(t)},
	})
	if err != nil {
		t.Fatal(err)
	}
	adopter, ok := engine.(downloader.TorrentAdopter)
	if !ok {
		t.Fatal("aria2 cannot take over a finished StremThru add")
	}
	task := stremThruTask("task-1")
	metadata := []byte("d4:infod4:name4:Showee")

	seed, err := adopter.AdoptTorrent(context.Background(), task, metadata)
	if err != nil {
		t.Fatal(err)
	}

	add, ok := rpc.call("aria2.addTorrent")
	if !ok || len(add.Params) != 3 {
		t.Fatalf("addTorrent = %+v", add)
	}
	var payload string
	if err := json.Unmarshal(add.Params[0], &payload); err != nil || payload != base64.StdEncoding.EncodeToString(metadata) {
		t.Fatalf("torrent payload = %s", add.Params[0])
	}
	var options map[string]string
	if err := json.Unmarshal(add.Params[2], &options); err != nil {
		t.Fatal(err)
	}
	taskDir := filepath.Join(dir, task.ID)
	want := map[string]string{
		"gid":             aria2TaskGID(task.ID),
		"dir":             taskDir,
		"check-integrity": "true",
		"seed-time":       "120",
		"seed-ratio":      "1.5",
	}
	for key, value := range want {
		if options[key] != value {
			t.Fatalf("option %s = %q, want %q (options %v)", key, options[key], value, options)
		}
	}
	if len(options) != len(want) {
		t.Fatalf("options = %v", options)
	}
	if seed.Engine != "aria2" || seed.ID != aria2TaskGID(task.ID) || seed.InfoHash != "abcdef" || seed.Path != taskDir || seed.Snapshot == nil || seed.Cleanup == nil {
		t.Fatalf("seed = %+v", seed)
	}
}

func TestAria2HandOffFailureKeepsTheFiles(t *testing.T) {
	rpc := &fakeRPC{failAdd: true}
	dir := t.TempDir()
	task := stremThruTask("task-1")
	file := filepath.Join(dir, task.ID, "Show", "e1.mkv")
	if err := os.MkdirAll(filepath.Dir(file), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(file, []byte("episode"), 0o644); err != nil {
		t.Fatal(err)
	}
	engine := Aria2{URL: rpc.serve(t), Dir: dir, RetainSeed: true}

	if seed, err := engine.AdoptTorrent(context.Background(), task, []byte("torrent")); err == nil || seed != nil {
		t.Fatalf("seed = %+v, err = %v", seed, err)
	}
	if data, err := os.ReadFile(file); err != nil || string(data) != "episode" {
		t.Fatalf("files after a failed hand-off: %q, %v", data, err)
	}
}

// TestAria2VerifiesAnAdoptedTorrentOnDiskInsteadOfDownloadingIt runs a real
// aria2c, where one is installed, with no peer to download from: an intact
// torrent seeds at once, and in one with a damaged piece aria2 counts every
// other piece as present, so it checked the files rather than taking them on
// trust or starting over.
func TestAria2VerifiesAnAdoptedTorrentOnDiskInsteadOfDownloadingIt(t *testing.T) {
	aria2c, err := exec.LookPath("aria2c")
	if err != nil {
		t.Skip("aria2c is not installed")
	}
	dir := t.TempDir()
	port := freePort(t)
	cmd := exec.Command(aria2c, "--enable-rpc", "--rpc-listen-port="+strconv.Itoa(port), "--no-conf",
		"--enable-dht=false", "--bt-enable-lpd=false", "--enable-peer-exchange=false", "--quiet")
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = cmd.Process.Kill(); _ = cmd.Wait() })
	engine := Aria2{URL: "ws://127.0.0.1:" + strconv.Itoa(port) + "/jsonrpc", Dir: dir, RetainSeed: true, SeedDuration: time.Hour}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	for engine.Check(ctx) != nil {
		if ctx.Err() != nil {
			t.Fatal("aria2c did not start")
		}
		time.Sleep(100 * time.Millisecond)
	}

	intact := finishedTorrent(t, dir, "task-1", "intact")
	damaged := finishedTorrent(t, dir, "task-2", "damaged")
	file := filepath.Join(dir, "task-2", "Show", "e2.mkv")
	data, err := os.ReadFile(file)
	if err != nil {
		t.Fatal(err)
	}
	data[100] ^= 0xff
	if err := os.WriteFile(file, data, 0o644); err != nil {
		t.Fatal(err)
	}

	intactSeed := adoptUntil(ctx, t, engine, intact, func(downloaded, total int64) bool { return downloaded == total })
	adoptUntil(ctx, t, engine, damaged, func(downloaded, total int64) bool { return downloaded == total-testPieceLength })

	aria, err := engine.client(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer aria.Close()
	status, err := tellAria2Status(aria, intactSeed.ID)
	if err != nil || string(status.Status) != "active" || filepath.Clean(status.Dir) != filepath.Join(dir, intact.task.ID) {
		t.Fatalf("status = %+v, %v", status, err)
	}
	for name, want := range intact.files {
		if got, err := os.ReadFile(filepath.Join(dir, intact.task.ID, "Show", name)); err != nil || !bytes.Equal(got, want) {
			t.Fatalf("%s changed: %v", name, err)
		}
	}
}

const testPieceLength = 16 << 10

type finished struct {
	task     downloader.DownloadTask
	files    map[string][]byte
	metadata []byte
}

// finishedTorrent lays out a torrent's files in the task folder in the
// torrent's own tree, as the streaming engine leaves them.
func finishedTorrent(t *testing.T, dir, id, label string) finished {
	content := filepath.Join(dir, id, "Show")
	files := map[string][]byte{
		"e1.mkv": bytes.Repeat([]byte(label+" first episode "), 6000),
		"e2.mkv": bytes.Repeat([]byte(label+" second episode "), 5000),
	}
	if err := os.MkdirAll(content, 0o755); err != nil {
		t.Fatal(err)
	}
	for name, data := range files {
		if err := os.WriteFile(filepath.Join(content, name), data, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	info := metainfo.Info{PieceLength: testPieceLength}
	if err := info.BuildFromFilePath(content); err != nil {
		t.Fatal(err)
	}
	infoBytes, err := bencode.Marshal(info)
	if err != nil {
		t.Fatal(err)
	}
	metadata, err := bencode.Marshal(metainfo.MetaInfo{InfoBytes: infoBytes})
	if err != nil {
		t.Fatal(err)
	}
	return finished{task: stremThruTask(id), files: files, metadata: metadata}
}

func adoptUntil(ctx context.Context, t *testing.T, engine Aria2, f finished, done func(downloaded, total int64) bool) *downloader.Seed {
	seed, err := engine.AdoptTorrent(ctx, f.task, f.metadata)
	if err != nil {
		t.Fatal(err)
	}
	for {
		snapshot, err := seed.Snapshot(ctx)
		if err == nil && snapshot.Total != nil && done(snapshot.Downloaded, *snapshot.Total) {
			return seed
		}
		if ctx.Err() != nil {
			t.Fatalf("%s: aria2 holds %+v, %v", f.task.ID, snapshot, err)
		}
		time.Sleep(100 * time.Millisecond)
	}
}

func freePort(t *testing.T) int {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	return listener.Addr().(*net.TCPAddr).Port
}
