//go:build !windows

package system

import (
	"os"
	"path/filepath"
	"testing"

	"golang.org/x/sys/unix"
)

func TestFreeDiskBytesReportsPathFreeDisk(t *testing.T) {
	downloadDir := t.TempDir()
	// Other writers on the same filesystem move Bavail between any two reads,
	// so FreeDiskBytes is bracketed by a statfs before and after it. A run
	// whose result leaves the bracket (space taken and given back mid-call)
	// is retried; a wrong formula or path misses the bracket on every try.
	var before, got, after int64
	for attempt := 0; attempt < 20; attempt++ {
		before = availBytes(t, downloadDir)
		var err error
		got, err = FreeDiskBytes(downloadDir)
		if err != nil {
			t.Fatal(err)
		}
		after = availBytes(t, downloadDir)
		if min(before, after) <= got && got <= max(before, after) {
			return
		}
	}
	t.Fatalf("expected free disk between %d and %d, got %d", before, after, got)
}

func availBytes(t *testing.T, path string) int64 {
	t.Helper()
	var stat unix.Statfs_t
	if err := unix.Statfs(path, &stat); err != nil {
		t.Fatalf("statfs %s: %v", path, err)
	}
	return int64(stat.Bavail) * int64(stat.Bsize)
}

func TestExistingStatPathFallsBackToExistingParent(t *testing.T) {
	root := t.TempDir()
	missing := filepath.Join(root, "missing", "child")
	got, err := existingStatPath(missing)
	if err != nil {
		t.Fatal(err)
	}
	if got != root {
		t.Fatalf("expected root fallback %s, got %s", root, got)
	}
	got, err = existingStatPath("")
	if err != nil {
		t.Fatal(err)
	}
	if got != "." {
		t.Fatalf("expected current directory fallback, got %s", got)
	}
}

func TestExistingStatPathReturnsStatErrors(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root can stat unreadable directories")
	}
	root := t.TempDir()
	locked := filepath.Join(root, "locked")
	if err := os.Mkdir(locked, 0o000); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(locked, 0o700) })
	if _, err := existingStatPath(filepath.Join(locked, "child")); err == nil {
		t.Fatal("expected stat permission error")
	}
}
