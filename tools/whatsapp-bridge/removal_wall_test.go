//go:build darwin || linux

package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"go.mau.fi/whatsmeow/store"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
	waLog "go.mau.fi/whatsmeow/util/log"
)

var removalChat = types.NewJID("15551230001", types.DefaultUserServer)

func writeCallerFile(t *testing.T, path, text string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(text), 0o600); err != nil {
		t.Fatal(err)
	}
}

func runQuietRemovalCapture(t *testing.T, helper string) {
	t.Helper()
	runDoorCapture(t, helper, removalChat.String(), time.Now, testVolume, func(c *scriptedProviderClient, stop chan struct{}) {
		c.onConnect = func(c *scriptedProviderClient) error {
			c.emit(&events.Connected{})
			close(stop)
			return nil
		}
	})
}

// Obtain a filename and directory from a real capture. Removing the published
// batch here models a file left behind after the hand-over no longer names it.
func leaveBridgeMediaOrphan(t *testing.T, helper string) string {
	t.Helper()
	seedPairedSession(t, helper)
	runDoorCapture(t, helper, removalChat.String(), time.Now, testVolume, func(c *scriptedProviderClient, stop chan struct{}) {
		c.defaultData = []byte("bridge voice")
		c.onConnect = func(c *scriptedProviderClient) error {
			c.emit(&events.Connected{})
			c.emit(doorAudioEvent(removalChat, "fixture-voice", "/mms/removal/voice", len(c.defaultData)))
			close(stop)
			return nil
		}
	})
	spool := filepath.Join(helper, spoolDirName)
	records := readAllHandoverRecords(t, spool)
	if len(records) != 1 || records[0].MediaPath == "" {
		t.Fatalf("capture did not publish the fixture media: %+v", records)
	}
	names := handoverRecordNames(t, spool)
	if len(names) != 1 {
		t.Fatalf("capture published %v, want one batch", names)
	}
	if err := os.Remove(filepath.Join(spool, names[0])); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(helper, records[0].MediaPath)
	if got := string(handoverFileBytes(t, path)); got != "bridge voice" {
		t.Fatalf("bad fixture media %q", got)
	}
	return path
}

func TestRemovalWallSweepsOnlyBridgeNamesAndCountsCallerFiles(t *testing.T) {
	helper := filepath.Join(t.TempDir(), "helper")
	orphan := leaveBridgeMediaOrphan(t, helper)
	note := filepath.Join(helper, ".notes.tmp")
	caller := filepath.Join(filepath.Dir(orphan), "caller-file.ogg")
	writeCallerFile(t, note, "caller temporary note")
	writeCallerFile(t, caller, "caller voice")

	runQuietRemovalCapture(t, helper)

	if bytes, err := os.ReadFile(orphan); err != nil || string(bytes) != "bridge voice" {
		t.Errorf("bridge removed published hand-over media (connector's job): %q, %v", bytes, err)
	}
	if bytes, err := os.ReadFile(note); err != nil || string(bytes) != "caller temporary note" {
		t.Errorf("startup changed caller .notes.tmp: %q, %v", bytes, err)
	}
	if bytes, err := os.ReadFile(caller); err != nil || string(bytes) != "caller voice" {
		t.Errorf("startup changed caller file in the bridge's media directory: %q, %v", bytes, err)
	}
	var status struct {
		UnrecognizedFiles int `json:"unrecognized_files"`
	}
	if err := json.Unmarshal(handoverFileBytes(t, filepath.Join(helper, captureStatusName)), &status); err != nil {
		t.Fatal(err)
	}
	if status.UnrecognizedFiles < 1 {
		t.Errorf("capture status counted %d unrecognized files, want at least the caller .notes.tmp", status.UnrecognizedFiles)
	}
}

func TestRemovalWallLeavesBridgeFilenameInCallerDirectory(t *testing.T) {
	root := t.TempDir()
	helper := filepath.Join(root, "helper")
	orphan := leaveBridgeMediaOrphan(t, helper)
	dir := filepath.Dir(orphan)
	// Replace the entire bridge directory so none of its ownership state comes
	// with it. The caller deliberately uses an actual bridge-generated name.
	if err := os.Rename(dir, filepath.Join(root, "original-media")); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	writeCallerFile(t, orphan, "caller bytes under a generated name")

	runQuietRemovalCapture(t, helper)

	if bytes, err := os.ReadFile(orphan); err != nil || string(bytes) != "caller bytes under a generated name" {
		t.Errorf("startup swept a generated name from a caller-created directory: %q, %v", bytes, err)
	}
}

func TestRemovalWallDoesNotFollowMediaParentLink(t *testing.T) {
	root := t.TempDir()
	helper := filepath.Join(root, "helper")
	orphan := leaveBridgeMediaOrphan(t, helper)
	mediaRoot := filepath.Dir(filepath.Dir(orphan))
	outside := filepath.Join(root, "outside-media")
	if err := os.Rename(mediaRoot, outside); err != nil {
		t.Fatal(err)
	}
	rel, err := filepath.Rel(mediaRoot, orphan)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, mediaRoot); err != nil {
		t.Fatal(err)
	}

	runQuietRemovalCapture(t, helper)

	if bytes, err := os.ReadFile(filepath.Join(outside, rel)); err != nil || string(bytes) != "bridge voice" {
		t.Errorf("startup followed a parent symlink and changed outside media: %q, %v", bytes, err)
	}
	if target, err := os.Readlink(mediaRoot); err != nil || target != outside {
		t.Errorf("startup changed the media symlink: %q, %v", target, err)
	}
}

func TestRemovalWallPairingAndUnlinkThroughRun(t *testing.T) {
	t.Run("pairing refuses QR and status links", func(t *testing.T) {
		root := t.TempDir()
		helper := filepath.Join(root, "helper")
		if err := os.Mkdir(helper, 0o700); err != nil {
			t.Fatal(err)
		}
		target := filepath.Join(root, "pairing-link-target")
		writeCallerFile(t, target, "caller pairing target")
		note := filepath.Join(helper, ".notes.tmp")
		writeCallerFile(t, note, "pairing note")
		links := []string{filepath.Join(helper, qrPNGFileName), filepath.Join(helper, "pairing-status.json")}
		for _, path := range links {
			if err := os.Symlink(target, path); err != nil {
				t.Fatal(err)
			}
		}

		t.Setenv(stateDirEnv, helper)
		deps := defaultBridgeDeps()
		deps.checkWAVersion = nil
		deps.newClient = func(device *store.Device, _ waLog.Logger) providerClient {
			c := newScriptedClient(device)
			c.onConnect = func(c *scriptedProviderClient) error {
				c.emit(&events.QR{Codes: []string{"made-up-qr"}})
				return nil
			}
			return c
		}
		if err := run([]string{"--pair-only"}, deps); err == nil || err.Error() != "qr_artifact_failed" {
			t.Fatalf("pairing did not refuse the linked QR: %v", err)
		}
		if got := string(handoverFileBytes(t, target)); got != "caller pairing target" {
			t.Fatalf("pairing wrote through a link: %q", got)
		}
		for _, path := range links {
			if got, err := os.Readlink(path); err != nil || got != target {
				t.Errorf("pairing changed link %s: %q, %v", filepath.Base(path), got, err)
			}
		}
		if bytes, err := os.ReadFile(note); err != nil || string(bytes) != "pairing note" {
			t.Errorf("pair-only swept a caller file: %q, %v", bytes, err)
		}
	})

	t.Run("unlink logs out and removes the session while leaving caller files", func(t *testing.T) {
		helper := filepath.Join(t.TempDir(), "helper")
		seedPairedSession(t, helper)
		note := filepath.Join(helper, ".notes.tmp")
		writeCallerFile(t, note, "unlink note")
		t.Setenv(stateDirEnv, helper)
		deps := defaultBridgeDeps()
		var client *scriptedProviderClient
		deps.newClient = func(device *store.Device, _ waLog.Logger) providerClient {
			client = newScriptedClient(device)
			return client
		}

		if err := run([]string{"--unlink"}, deps); err != nil {
			t.Fatal(err)
		}
		if client == nil || atomic.LoadInt32(&client.logoutCalls) != 1 {
			t.Fatal("run(--unlink) did not log out the linked device")
		}
		if _, err := os.Lstat(filepath.Join(helper, sessionDBName)); !os.IsNotExist(err) {
			t.Errorf("unlink left the session database: %v", err)
		}
		if bytes, err := os.ReadFile(note); err != nil || string(bytes) != "unlink note" {
			t.Errorf("unlink swept a caller file: %q, %v", bytes, err)
		}
	})
}
