package buildinfo

import "testing"

// [spec: cli/version-output]
func TestStringFormatsReleaseVersionAndShortCommit(t *testing.T) {
	restore := set(t, "v2.10.0", "b19291b7e7e5d1a2c3f4a5b6c7d8e9f0a1b2c3d4")
	defer restore()

	if got, want := String(), "2.10.0 (b19291b)"; got != want {
		t.Fatalf("String() = %q, want %q", got, want)
	}
	if got, want := Version(), "2.10.0"; got != want {
		t.Fatalf("Version() = %q, want %q", got, want)
	}
}

// [spec: cli/version-output]
func TestStringKeepsNonSemverVersions(t *testing.T) {
	restore := set(t, "nightly", "abcdef0123")
	defer restore()

	if got, want := String(), "nightly (abcdef0)"; got != want {
		t.Fatalf("String() = %q, want %q", got, want)
	}
}

func TestVersionDefaultsToDev(t *testing.T) {
	restore := set(t, "", "")
	defer restore()

	if got := Version(); got != "dev" {
		t.Fatalf("Version() = %q, want dev", got)
	}
}

func TestFormatOmitsMissingCommit(t *testing.T) {
	if got := format("dev", ""); got != "dev" {
		t.Fatalf("format() = %q, want dev", got)
	}
}

func TestNormalizeVersionOnlyStripsTagPrefix(t *testing.T) {
	cases := map[string]string{"v2.10.0": "2.10.0", "2.10.0": "2.10.0", "vnext": "vnext", " v1.2.3 ": "1.2.3", "v": "v"}
	for in, want := range cases {
		if got := normalizeVersion(in); got != want {
			t.Errorf("normalizeVersion(%q) = %q, want %q", in, got, want)
		}
	}
}

func set(t *testing.T, v, c string) func() {
	t.Helper()
	prevVersion, prevCommit := version, commit
	version, commit = v, c
	return func() { version, commit = prevVersion, prevCommit }
}
