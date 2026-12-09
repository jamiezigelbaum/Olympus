package main

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

func TestMissingStateDirFixture(t *testing.T) {
	if os.Getenv("L7_MISSING_STATE_DIR_FIXTURE") != "1" {
		t.Skip("entry point subprocess only")
	}
	// On an empty home the read-only list mode can only refuse startup.
	if err := run([]string{"--list-chats"}, defaultBridgeDeps()); err == nil {
		t.Fatal("bridge accepted startup without a state directory")
	}
}

func TestBridgeWithNoStateDirDoesNotTouchTheLegacyHome(t *testing.T) {
	home := filepath.Join(t.TempDir(), "home")
	if err := os.Mkdir(home, 0o700); err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(os.Args[0], "-test.run=^TestMissingStateDirFixture$")
	cmd.Env = append(os.Environ(),
		"L7_MISSING_STATE_DIR_FIXTURE=1",
		"HOME="+home,
		stateDirEnv+"=",
	)
	if output, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("entry point fixture: %v\n%s", err, output)
	}
	legacy := filepath.Join(home, ".local", "share", "olympus", "whatsapp-live")
	if _, err := os.Lstat(legacy); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("bridge touched the legacy home without a state directory: stat returned %v", err)
	}
}
