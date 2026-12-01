package main

import (
	"bytes"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/saltbo/zpan/internal/buildinfo"
	"github.com/saltbo/zpan/internal/config"
)

// [spec: cli/version-output]
func TestRootCommandPrintsVersion(t *testing.T) {
	for _, args := range [][]string{{"--version"}, {"version"}} {
		root := rootCommand()
		var out bytes.Buffer
		root.SetOut(&out)
		root.SetArgs(args)
		if err := root.Execute(); err != nil {
			t.Fatalf("%v: %v", args, err)
		}
		if got, want := out.String(), buildinfo.String()+"\n"; got != want {
			t.Fatalf("%v printed %q, want %q", args, got, want)
		}
	}
}

// [spec: cli/heartbeat-version]
func TestRegistrationHeartbeatReportsBuildVersion(t *testing.T) {
	heartbeat := registrationHeartbeat(config.Config{Engine: "auto", MaxConcurrentTasks: 1})
	if heartbeat.Version != buildinfo.Version() {
		t.Fatalf("heartbeat version = %q, want %q", heartbeat.Version, buildinfo.Version())
	}
}

// Builds the binary the way the Dockerfile does, so a renamed package or
// variable that would make -X a silent no-op fails here.
// [spec: cli/version-output]
func TestLinkerInjectsVersionAndCommit(t *testing.T) {
	if testing.Short() {
		t.Skip("builds the binary")
	}
	goBin, err := exec.LookPath("go")
	if err != nil {
		t.Skip("go toolchain not on PATH")
	}
	bin := filepath.Join(t.TempDir(), "zpan")
	ldflags := "-X github.com/saltbo/zpan/internal/buildinfo.version=v2.10.0 " +
		"-X github.com/saltbo/zpan/internal/buildinfo.commit=b19291b7e7e5d1a2c3f4"
	build := exec.Command(goBin, "build", "-trimpath", "-ldflags", ldflags, "-o", bin, ".")
	if out, err := build.CombinedOutput(); err != nil {
		t.Fatalf("go build: %v\n%s", err, out)
	}
	out, err := exec.Command(bin, "--version").Output()
	if err != nil {
		t.Fatalf("zpan --version: %v", err)
	}
	if got, want := strings.TrimSpace(string(out)), "2.10.0 (b19291b)"; got != want {
		t.Fatalf("zpan --version = %q, want %q", got, want)
	}
}
