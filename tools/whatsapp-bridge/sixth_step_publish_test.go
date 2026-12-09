//go:build darwin || linux

package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"syscall"
	"testing"
	"time"

	"go.mau.fi/whatsmeow/proto/waCommon"
	"go.mau.fi/whatsmeow/proto/waHistorySync"
	"go.mau.fi/whatsmeow/proto/waWeb"
	"go.mau.fi/whatsmeow/store"
	"go.mau.fi/whatsmeow/types/events"
	waLog "go.mau.fi/whatsmeow/util/log"
	"google.golang.org/protobuf/proto"
)

const sixthVoice = "made-up sixth-step voice bytes"
const sixthPublishCutEnv = "L7_SIXTH_PUBLISH_CUT"

func sixthBridge(runClient func(*scriptedProviderClient), free uint64) bridgeDeps {
	stop := make(chan struct{})
	deps := defaultBridgeDeps()
	deps.checkWAVersion = nil
	deps.space = spaceOf(&free, testVolume)
	deps.stop = stop
	deps.newClient = func(device *store.Device, _ waLog.Logger) providerClient {
		client := newScriptedClient(device)
		client.onConnect = func(c *scriptedProviderClient) error {
			runClient(c)
			select {
			case <-stop:
			default:
				close(stop)
			}
			return nil
		}
		return client
	}
	return deps
}

func sixthKill(t *testing.T) {
	t.Helper()
	if err := syscall.Kill(os.Getpid(), syscall.SIGKILL); err != nil {
		t.Fatal(err)
	}
	select {}
}

func sixthChild(t *testing.T, state, scope, fixture string, settings ...string) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=^"+fixture+"$")
	cmd.Env = append(os.Environ(), stateDirEnv+"="+state, allowedChatsEnv+"="+scope)
	cmd.Env = append(cmd.Env, settings...)
	out, err := cmd.CombinedOutput()
	if ctx.Err() != nil || err == nil {
		t.Fatalf("%s missed the crash cut: %v\n%s", fixture, err, out)
	}
	if exit, ok := err.(*exec.ExitError); !ok || !exit.Sys().(syscall.WaitStatus).Signaled() {
		t.Fatalf("%s exited before the crash cut: %v\n%s", fixture, err, out)
	}
	assertKilledBySIGKILL(t, err, fixture)
}

func TestSixthPublishCrashFixture(t *testing.T) {
	cut := os.Getenv(sixthPublishCutEnv)
	if cut == "" {
		t.Skip("publish crash subprocess only")
	}

	// Write primer as batch 1, then a two-voice chunk as batch 2 so batch 2
	// always has two hard links and batch 1 is already published.
	deps := sixthBridge(func(c *scriptedProviderClient) {
		c.emit(textEvent(removalChat, "primer", "made-up earlier batch"))
		conv := &waHistorySync.Conversation{ID: proto.String(removalChat.String())}
		for i := 1; i <= 2; i++ {
			id := fmt.Sprintf("voice-%d", i)
			direct := "/fixture/" + id
			payload := sixthVoice + " " + id
			c.mediaBytes[direct] = []byte(payload)
			conv.Messages = append(conv.Messages, &waHistorySync.HistorySyncMsg{Message: &waWeb.WebMessageInfo{
				Key:     &waCommon.MessageKey{ID: proto.String(id)},
				Message: doorAudioMessage(direct, len(payload)),
			}})
		}
		c.emit(&events.HistorySync{Data: &waHistorySync.HistorySync{
			SyncType:      waHistorySync.HistorySync_FULL.Enum(),
			Conversations: []*waHistorySync.Conversation{conv},
		}})
	}, testVolume)

	state := os.Getenv(stateDirEnv)
	spool := filepath.Join(state, "spool")
	tmp := filepath.Join(spool, ".tmp")
	batch, links := 0, 0
	deps.writeHook = func(point string) {
		switch point {
		case "batch_temp_before_sync", "batch_before_ready":
			batch++
			if batch == 2 && cut == "before-ready" {
				sixthKill(t)
			}
		case "batch_temp_after_sync", "batch_after_ready":
			if batch == 2 && cut == "after-ready" {
				sixthKill(t)
			}
		case "batch_media_linked":
			if batch == 2 {
				links++
				if cut == fmt.Sprintf("after-link-%d", links) {
					sixthKill(t)
				}
			}
		case "batch_after_record_move":
			if batch == 2 && cut == "after-record-move" {
				sixthKill(t)
			}
		case "leaf_during_removal":
			if batch == 2 && cut == "during-leaf-removal" {
				sixthKill(t)
			}
		case "media_after_link":
			if links != 0 {
				return
			}
			switch cut {
			case "after-link-2":
				sixthKill(t)
			case "after-link-1", "after-record-move", "during-leaf-removal":
				// The audited writer exposes only a hook after the complete
				// link loop. Reproduce the exact disk image at its missing
				// hooks before killing this same capture process.
				sixthPublishImage(t, state, tmp, spool, cut)
				sixthKill(t)
			}
		}
	}
	if err := run([]string{"--capture-approved"}, deps); err != nil {
		t.Fatal(err)
	}
}

func sixthPublishImage(t *testing.T, state, tmp, spool, cut string) {
	t.Helper()
	leaves := auditLeaves(t, tmp)
	if len(leaves) != 1 {
		t.Fatalf("capture has %d leaves, want one", len(leaves))
	}
	leaf := filepath.Join(tmp, leaves[0])
	batches, err := filepath.Glob(filepath.Join(leaf, "batches", "*.tmp"))
	if err != nil || len(batches) != 1 {
		t.Fatalf("expected one complete unpublished batch, got %v (%v)", batches, err)
	}
	if cut == "after-link-1" {
		raw := readFileOrFail(t, batches[0])
		records := bytes.Split(bytes.TrimSpace([]byte(raw)), []byte("\n"))
		if len(records) != 2 {
			t.Fatalf("batch has %d records, want two", len(records))
		}
		var second spoolRecord
		if err := json.Unmarshal(records[1], &second); err != nil || second.MediaPath == "" {
			t.Fatalf("missing second media link: %v", err)
		}
		if err := os.Remove(filepath.Join(state, second.MediaPath)); err != nil {
			t.Fatal(err)
		}
		return
	}
	seq := readSpoolSeq(filepath.Join(state, "spool-seq")) + 1
	writeCallerFile(t, filepath.Join(state, "spool-seq"), fmt.Sprintf("%d\n", seq))
	if err := os.Rename(batches[0], filepath.Join(spool, fmt.Sprintf("%020d.jsonl", seq))); err != nil {
		t.Fatal(err)
	}
	if cut == "during-leaf-removal" {
		// Interrupt the audited remover between removing the ownership
		// tag and rmdir. The next start must not leave the old leaf behind.
		entries, err := os.ReadDir(leaf)
		if err != nil {
			t.Fatal(err)
		}
		for _, entry := range entries {
			if err := os.RemoveAll(filepath.Join(leaf, entry.Name())); err != nil {
				t.Fatal(err)
			}
		}
	}
}

func TestSixthPublishSettlesEveryCutBeforeEachRestartMode(t *testing.T) {
	cuts := []string{"before-ready", "after-ready", "after-link-1", "after-link-2", "after-record-move", "during-leaf-removal"}
	modes := []string{"capture-approved", "pair-only", "list-chats", "unlink"}
	for _, cut := range cuts {
		for _, approval := range []string{"approved", "narrowed"} {
			for _, mode := range modes {
				name := cut + "/" + approval + "/" + mode
				if cut == "after-link-2" && approval == "narrowed" && mode == "capture-approved" {
					name += "/voice-note-with-its-chat-narrowed"
				}
				if cut == "after-link-2" && approval == "approved" && mode == "pair-only" {
					name += "/pair-only-restart"
				}
				t.Run(name, func(t *testing.T) {
					state := filepath.Join(t.TempDir(), "helper")
					seedPairedSession(t, state)
					sixthChild(t, state, removalChat.String(), "TestSixthPublishCrashFixture", sixthPublishCutEnv+"="+cut)
					scope := removalChat.String()
					if approval == "narrowed" {
						scope = "15550008888@s.whatsapp.net"
					}
					t.Setenv(stateDirEnv, state)
					t.Setenv(allowedChatsEnv, scope)
					spool := filepath.Join(state, "spool")
					tmp := filepath.Join(spool, ".tmp")
					oldLeaves := sixthLeafNames(t, tmp)
					if len(oldLeaves) != 1 {
						t.Fatalf("crash left %d run leaves, want one", len(oldLeaves))
					}
					want := []string{"primer"}
					if cut != "before-ready" {
						want = append(want, "voice-1", "voice-2")
					}
					checkedAtConnect := false
					check := func() { sixthCheckPublication(t, state, spool, tmp, oldLeaves[0], want) }
					deps := sixthBridge(func(*scriptedProviderClient) {
						check()
						checkedAtConnect = true
					}, testVolume)
					if mode != "capture-approved" {
						deps.stop = nil
					}
					if err := run([]string{"--" + mode}, deps); err != nil {
						t.Fatalf("restart %s: %v", mode, err)
					}
					if !checkedAtConnect || !t.Failed() {
						check()
					}
				})
			}
		}
	}
}

func sixthLeafNames(t *testing.T, tmp string) []string {
	t.Helper()
	entries, err := os.ReadDir(tmp)
	if err != nil && !os.IsNotExist(err) {
		t.Fatal(err)
	}
	var names []string
	for _, entry := range entries {
		if entry.IsDir() {
			names = append(names, entry.Name())
		}
	}
	return names
}

func sixthCheckPublication(t *testing.T, state, spool, tmp, oldLeaf string, want []string) {
	var ids []string
	named := map[string]bool{}
	for _, record := range readAllHandoverRecords(t, spool) {
		ids = append(ids, record.ID)
		if record.MediaPath != "" {
			path := filepath.Join(state, record.MediaPath)
			named[path] = true
			if raw := readFileOrFail(t, path); raw != sixthVoice+" "+record.ID {
				t.Errorf("media named by %s has bytes %q", record.ID, raw)
			}
		}
		if record.ID != "primer" && record.MediaPath == "" {
			t.Errorf("%s lost its media path", record.ID)
		}
	}
	media := filepath.Join(spool, "media")
	if _, err := os.Stat(media); err == nil {
		auditRegularFiles(t, media, func(path string, _ []byte) {
			if filepath.Base(path) != ".olympus-bridge-owned" && !named[path] {
				t.Errorf("published media has no hand-over record: %s", path)
			}
		})
	} else if !os.IsNotExist(err) {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(ids, want) {
		t.Errorf("earlier batches after settlement = %v, want exactly %v", ids, want)
	}
	batches := 0
	for _, name := range handoverRecordNames(t, spool) {
		if strings.HasSuffix(name, ".jsonl") && !strings.HasPrefix(name, ".") {
			batches++
		}
	}
	expectedBatches := 1
	if len(want) > 1 {
		expectedBatches++
	}
	if batches != expectedBatches {
		t.Errorf("hand-over has %d batches, want %d", batches, expectedBatches)
	}
	for _, name := range sixthLeafNames(t, tmp) {
		if name == oldLeaf {
			t.Errorf("restart left the earlier run leaf %s", oldLeaf)
		}
	}
}
