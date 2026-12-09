package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

// Linked accounts and network connections are unnecessary to exercise the
// bridge's writers and the lock taken by the production unlink command.
func TestConnectorFixture(t *testing.T) {
	stateDir := os.Getenv(stateDirEnv)
	switch os.Getenv("L7_BRIDGE_FIXTURE") {
	case "spool":
		if os.Getenv(allowedChatsEnv) != "" {
			allowed, err := approvedCaptureChats(true)
			if err != nil {
				t.Fatal(err)
			}
			in, err := os.Open(os.Getenv("L7_ARCHIVE_STREAM"))
			if err != nil {
				t.Fatal(err)
			}
			defer in.Close()
			var record spoolRecord
			if err := json.NewDecoder(in).Decode(&record); err != nil {
				t.Fatal(err)
			}
			spoolDir := filepath.Join(stateDir, "spool")
			if err := os.MkdirAll(spoolDir, 0o700); err != nil {
				t.Fatal(err)
			}
			writer := newSpoolWriter(spoolDir)
			go writer.run()
			if chatCaptureAllowed(record.ChatJID, allowed) {
				writer.enqueue(record)
			}
			writer.close()
			return
		}
		in, err := os.Open(os.Getenv("L7_ARCHIVE_STREAM"))
		if err != nil {
			t.Fatal(err)
		}
		defer in.Close()
		var record spoolRecord
		if err := json.NewDecoder(in).Decode(&record); err != nil {
			t.Fatal(err)
		}
		spoolDir := filepath.Join(stateDir, "spool")
		if err := os.MkdirAll(spoolDir, 0o700); err != nil {
			t.Fatal(err)
		}
		writer := newSpoolWriter(spoolDir)
		go writer.run()
		writer.enqueue(record)
		writer.close()
	case "qr":
		path, err := writeQRPNG("made-up WhatsApp pairing code", stateDir)
		if err != nil {
			t.Fatal(err)
		}
		emitPairingEvent(map[string]any{"event": "qr", "qr_png_path": path})
	case "linked":
		removePairOnlyQR(stateDir)
		emitPairingEvent(map[string]any{
			"event": "ready", "status": "ready",
			"proof":           map[string]bool{"authenticated": true, "device_persisted": true},
			"capture_started": false,
		})
		writePairingStatus(stateDir, map[string]string{"status": "linked"})
	case "unlink-locked":
		container, err := openSessionContainer(filepath.Join(stateDir, sessionDBName))
		if err != nil {
			t.Fatal(err)
		}
		if err := container.Close(); err != nil {
			t.Fatal(err)
		}
		release, err := holdBridgeSessionLock(stateDir)
		if err != nil {
			t.Fatal(err)
		}
		defer release()
		if err := run([]string{"--unlink"}, defaultBridgeDeps()); err == nil || err.Error() != "session_busy" {
			t.Fatalf("locked --unlink returned %v, want session_busy", err)
		} else {
			t.Log(err)
		}
	default:
		t.Fatal("unknown connector fixture mode")
	}
}
