package main

import (
	"os"
	"path/filepath"
	"testing"

	"go.mau.fi/whatsmeow/store"
)

func TestConfigureDeviceIdentityRequestsFullHistorySync(t *testing.T) {
	configureDeviceIdentity()
	if !store.DeviceProps.GetRequireFullSync() {
		t.Fatalf("expected DeviceProps.RequireFullSync to be true")
	}
	cfg := store.DeviceProps.GetHistorySyncConfig()
	if cfg == nil {
		t.Fatalf("expected DeviceProps.HistorySyncConfig to be populated")
	}
	if cfg.GetFullSyncDaysLimit() < 365 {
		t.Fatalf("expected FullSyncDaysLimit >= 365, got %d", cfg.GetFullSyncDaysLimit())
	}
	if !cfg.GetSupportGroupHistory() {
		t.Fatalf("expected SupportGroupHistory to be true")
	}
}

func TestCountUnrecognizedHelperFilesIgnoresMigratedV1Originals(t *testing.T) {
	stateDir := t.TempDir()
	if err := os.Mkdir(filepath.Join(stateDir, "v1-originals"), 0o700); err != nil {
		t.Fatal(err)
	}
	n, err := countUnrecognizedHelperFiles(stateDir)
	if err != nil {
		t.Fatalf("countUnrecognizedHelperFiles: %v", err)
	}
	if n != 0 {
		t.Fatalf("expected 0 unrecognized files with v1-originals dir, got %d", n)
	}
	if err := os.WriteFile(filepath.Join(stateDir, "stray.txt"), []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	n, err = countUnrecognizedHelperFiles(stateDir)
	if err != nil {
		t.Fatalf("countUnrecognizedHelperFiles: %v", err)
	}
	if n != 1 {
		t.Fatalf("expected 1 unrecognized file for stray.txt, got %d", n)
	}
}
