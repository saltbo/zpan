// Package buildinfo carries the release version and commit the zpan binary was
// built from. Release builds set both through the linker:
//
//	go build -ldflags "-X github.com/saltbo/zpan/internal/buildinfo.version=v2.10.0 \
//	  -X github.com/saltbo/zpan/internal/buildinfo.commit=<sha>"
package buildinfo

import (
	"runtime/debug"
	"strings"
)

const shortCommitLength = 7

// Set with -ldflags -X. A plain `go build` leaves version at "dev".
var (
	version = "dev"
	commit  = ""
)

// Version is the release version without a leading "v", such as "2.10.0", or
// "dev" for a build that was not given one.
func Version() string {
	return normalizeVersion(version)
}

// Commit is the short commit SHA, or "" when the build carries none. A local
// `go build` inside a git checkout falls back to the revision Go embeds.
func Commit() string {
	if c := shortCommit(commit); c != "" {
		return c
	}
	return shortCommit(vcsRevision())
}

// String is what `zpan --version` prints: "2.10.0 (b19291b)", or just the
// version when no commit is known.
func String() string {
	return format(Version(), Commit())
}

func format(v, c string) string {
	if c == "" {
		return v
	}
	return v + " (" + c + ")"
}

func normalizeVersion(v string) string {
	v = strings.TrimSpace(v)
	if v == "" {
		return "dev"
	}
	if len(v) > 1 && v[0] == 'v' && v[1] >= '0' && v[1] <= '9' {
		return v[1:]
	}
	return v
}

func shortCommit(c string) string {
	c = strings.TrimSpace(c)
	if len(c) > shortCommitLength {
		return c[:shortCommitLength]
	}
	return c
}

func vcsRevision() string {
	info, ok := debug.ReadBuildInfo()
	if !ok {
		return ""
	}
	for _, s := range info.Settings {
		if s.Key == "vcs.revision" {
			return s.Value
		}
	}
	return ""
}
