//go:build darwin || linux

package main

import (
	"bytes"
	"context"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"go.mau.fi/whatsmeow/store"
	waLog "go.mau.fi/whatsmeow/util/log"
)

const auditVoice = "made-up fourth-audit audio payload"
const auditVoiceID = "fourth-audit-audio"

func TestFourthAuditMediaCrashFixture(t *testing.T) {
	cut := os.Getenv("L7_FOURTH_MEDIA_CUT")
	if cut == "" {
		t.Skip("media crash subprocess only")
	}
	stop := make(chan struct{})
	free := uint64(testVolume)
	deps := defaultBridgeDeps()
	deps.checkWAVersion = nil
	deps.space = spaceOf(&free, testVolume)
	deps.stop = stop
	deps.newClient = func(device *store.Device, _ waLog.Logger) providerClient {
		client := newScriptedClient(device)
		client.defaultData = []byte(auditVoice)
		client.onConnect = func(c *scriptedProviderClient) error {
			c.emit(doorAudioEvent(removalChat, auditVoiceID, "/fixture/voice", len(auditVoice)))
			close(stop)
			return nil
		}
		return client
	}
	deps.writeHook = func(point string) {
		// On the audited head media is already linked when the writer starts
		// to persist the sequence. Once linking moves into batch publication,
		// use the corresponding seam immediately after the link instead.
		downloaded := cut == "download" && point == "media_temp"
		linked := cut == "link" && (point == "media_after_link" ||
			point == "spool_seq" && auditVoiceAlreadyLinked(os.Getenv(stateDirEnv)))
		atCut := downloaded || linked
		if atCut {
			_ = syscall.Kill(os.Getpid(), syscall.SIGKILL)
			select {}
		}
	}
	if err := run([]string{"--capture-approved"}, deps); err != nil {
		t.Fatal(err)
	}
}

func auditVoiceAlreadyLinked(helper string) bool {
	linked := false
	spool := filepath.Join(helper, "spool")
	_ = filepath.WalkDir(spool, func(path string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if entry.IsDir() && entry.Name() == ".tmp" {
			return fs.SkipDir
		}
		if entry.Type().IsRegular() && filepath.Ext(path) == ".ogg" {
			raw, err := os.ReadFile(path)
			if err != nil {
				return err
			}
			if bytes.Equal(raw, []byte(auditVoice)) {
				linked = true
				return fs.SkipAll
			}
		}
		return nil
	})
	return linked
}

func auditVoicePaths(t *testing.T, helper string, inLeaf bool) []string {
	t.Helper()
	var paths []string
	auditRegularFiles(t, helper, func(path string, raw []byte) {
		rel, err := filepath.Rel(helper, path)
		if err != nil {
			t.Error(err)
			return
		}
		parts := strings.Split(filepath.ToSlash(rel), "/")
		isLeaf := len(parts) >= 4 && parts[0] == "spool" && parts[1] == ".tmp" && auditLeafShape.MatchString(parts[2])
		if isLeaf == inLeaf && bytes.Equal(raw, []byte(auditVoice)) {
			paths = append(paths, path)
		}
	})
	return paths
}

func TestFourthAuditMediaPublishesWithItsRecordAcrossCrashCuts(t *testing.T) {
	for _, cut := range []string{"download", "link"} {
		t.Run(cut, func(t *testing.T) {
			helper := filepath.Join(t.TempDir(), "helper")
			seedPairedSession(t, helper)
			ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
			defer cancel()
			cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestFourthAuditMediaCrashFixture$")
			cmd.Env = append(os.Environ(),
				stateDirEnv+"="+helper,
				allowedChatsEnv+"="+removalChat.String(),
				"L7_FOURTH_MEDIA_CUT="+cut,
			)
			out, err := cmd.CombinedOutput()
			if ctx.Err() != nil {
				t.Fatalf("bridge did not reach the %s cut: %s", cut, out)
			}
			if err == nil {
				t.Fatalf("bridge stopped without reaching the %s cut: %s", cut, out)
			}
			assertKilledBySIGKILL(t, err, cut)

			spool := filepath.Join(helper, "spool")
			leafMedia := auditVoicePaths(t, helper, true)
			otherMedia := auditVoicePaths(t, helper, false)
			if len(leafMedia) != 1 {
				t.Errorf("at the %s cut, downloaded voice copies in the run leaf = %v, want one", cut, leafMedia)
			}
			if cut == "download" && len(otherMedia) != 0 {
				t.Errorf("voice bytes escaped the leaf before any batch was written: %v", otherMedia)
			}
			if cut == "link" {
				whole := auditWholeRecords(t, spool, nil, false)[auditVoiceID]
				if len(otherMedia) != 1 || whole.MediaPath == "" || filepath.Join(helper, whole.MediaPath) != otherMedia[0] {
					t.Errorf("linked voice %v has no matching whole batch before rename: %+v", otherMedia, whole)
				}
			}
			if published := auditWholeRecords(t, spool, nil, true); len(published) != 0 {
				t.Errorf("batch already visible at the %s cut: %v", cut, published)
			}

			// Restart with no provider resend. Take the published batches and
			// only the files those batches identify.
			runQuietRemovalCapture(t, helper)
			publishedMedia := auditVoicePaths(t, helper, false)
			takenRecords, takenMedia := auditDrain(t, helper, nil)
			for _, path := range publishedMedia {
				if !bytes.Equal(takenMedia[path], []byte(auditVoice)) {
					t.Errorf("published voice file was not taken with a record: %s", path)
				}
			}
			if cut == "link" {
				record := takenRecords[auditVoiceID]
				if record.MediaPath == "" || !bytes.Equal(takenMedia[filepath.Join(helper, record.MediaPath)], []byte(auditVoice)) {
					t.Errorf("restart lost the linked voice or the whole record that names it: %+v", record)
				}
			}
			for _, inLeaf := range []bool{false, true} {
				if left := auditVoicePaths(t, helper, inLeaf); len(left) != 0 {
					t.Errorf("voice copies remain after the drain: %v", left)
				}
			}
		})
	}
}
