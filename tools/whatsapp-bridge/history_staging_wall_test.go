//go:build darwin || linux

package main

import (
	"os"
	"path/filepath"
	"testing"

	"go.mau.fi/whatsmeow/types"
)

func TestHistoryStagingWallRestartsWithoutResendingTheNotification(t *testing.T) {
	helper := filepath.Join(t.TempDir(), "helper")
	scope := types.NewJID("15551230001", types.DefaultUserServer).String()
	assertKilledBySIGKILL(t, runKillChild(t, helper, scope, "pair-only", "history_staging"), "history_staging")
	// The first process died while pairing, before it could save its session.
	// Seed only a disposable session. Neither this nor capture resends history.
	seedPairedSession(t, helper)
	runKillChild(t, helper, scope, "capture", "none",
		"L7_DOOR_NO_EVENTS=1", "L7_DOOR_TEXT_MARKER=ORIGINAL_STAGED_HISTORY")

	records := readAllHandoverRecords(t, filepath.Join(helper, spoolDirName))
	if len(records) != 1 || records[0].ID != "hist-msg-1" || records[0].Text != "HIST_ORIGINAL_STAGED_HISTORY" {
		t.Fatalf("restart lost the history staged before the kill: %+v", records)
	}
	if entries, err := os.ReadDir(filepath.Join(helper, historyPendingDir)); !os.IsNotExist(err) && (err != nil || len(entries) != 0) {
		t.Fatalf("history staging was not drained: %v, %v", entries, err)
	}
}
