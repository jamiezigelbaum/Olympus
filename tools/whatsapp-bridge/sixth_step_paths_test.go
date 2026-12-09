//go:build darwin || linux

package main

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestSixthBridgeRefusesRelativeStateFolder(t *testing.T) {
	for _, mode := range []string{"capture-approved", "pair-only", "list-chats", "unlink"} {
		t.Run(mode, func(t *testing.T) {
			root := t.TempDir()
			state := filepath.Join(root, "helper")
			seedPairedSession(t, state)
			t.Chdir(root)
			t.Setenv(stateDirEnv, "helper")
			t.Setenv(allowedChatsEnv, removalChat.String())
			connected := false
			deps := sixthBridge(func(*scriptedProviderClient) { connected = true }, testVolume)
			if mode != "capture-approved" {
				deps.stop = nil
			}
			err := run([]string{"--" + mode}, deps)
			if err == nil || connected {
				t.Errorf("%s accepted a relative state folder: error=%v, connected=%v", mode, err, connected)
			}
			if _, err := os.Stat(filepath.Join(state, "bridge.lock")); !errors.Is(err, os.ErrNotExist) {
				t.Errorf("%s touched the relative state folder: %v", mode, err)
			}
		})
	}
}

func TestSixthBridgeUsesOnlyTheStateRootCounter(t *testing.T) {
	state := filepath.Join(t.TempDir(), "helper")
	seedPairedSession(t, state)
	spool := filepath.Join(state, "spool")
	auditOwnedParent(t, spool)
	alternate := filepath.Join(spool, ".spool-seq")
	writeCallerFile(t, alternate, "9000\n")
	runDoorCapture(t, state, removalChat.String(), time.Now, testVolume, func(c *scriptedProviderClient, stop chan struct{}) {
		c.onConnect = func(c *scriptedProviderClient) error {
			c.emit(textEvent(removalChat, "counter", "made-up counter check"))
			close(stop)
			return nil
		}
	})
	if got := readFileOrFail(t, filepath.Join(state, "spool-seq")); got != "1\n" {
		t.Errorf("state root counter = %q, want first publish independent of the alternate", got)
	}
	if got := readFileOrFail(t, alternate); got != "9000\n" {
		t.Errorf("publish touched the caller file at the alternate counter path: %q", got)
	}
}
