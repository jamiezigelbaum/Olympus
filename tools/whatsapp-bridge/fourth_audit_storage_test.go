//go:build darwin || linux

package main

import (
	"bytes"
	"encoding/json"
	"io/fs"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"strings"
	"testing"
	"time"

	"go.mau.fi/whatsmeow/proto/waHistorySync"
	"go.mau.fi/whatsmeow/store"
	waLog "go.mau.fi/whatsmeow/util/log"
)

const auditLeafName = "0123456789abcdef0123456789abcdef"

var auditLeafShape = regexp.MustCompile("^[0-9a-f]{32}$")

func auditMkdir(t *testing.T, path string) {
	t.Helper()
	if err := os.MkdirAll(path, 0o700); err != nil {
		t.Fatal(err)
	}
}

// Recreate the on-disk tag of a bridge-created parent. The children planted
// below are caller-owned, even when their names resemble generated ones.
func auditOwnedParent(t *testing.T, path string) {
	t.Helper()
	auditMkdir(t, path)
	writeCallerFile(t, filepath.Join(path, ".olympus-bridge-owned"), "olympus-whatsapp-bridge-owned-v1\n")
}

func auditPlantDecoys(t *testing.T, helper string) (map[string]string, map[string]string) {
	t.Helper()
	spool := filepath.Join(helper, "spool")
	tmp := filepath.Join(spool, ".tmp")
	history := filepath.Join(helper, "history-pending")
	for _, parent := range []string{spool, tmp, history} {
		auditOwnedParent(t, parent)
	}
	names := []string{
		".batch-0123456789abcdef.tmp",
		".olympus-media-999999-00000000-voice-0123456789abcdef-0123456789abcdef.tmp",
		".olympus-tmp-kept.pb-0123456789abcdef.tmp",
		"kept.pb",
		"00000000000000999999.jsonl",
		"voice-0123456789abcdef.ogg",
		"voice-0123456789abcdef-1.ogg",
	}
	for _, base := range []string{
		"spool-seq", "capture-status.json", "native-service-readiness.json",
		"group-names.json", "media-waiting.json", "pairing-status.json", "qr.png",
	} {
		names = append(names, ".olympus-tmp-"+base+"-0123456789abcdef.tmp")
	}

	files, links := map[string]string{}, map[string]string{}
	for _, dir := range []string{helper, spool, tmp, history} {
		for _, name := range names {
			path := filepath.Join(dir, name)
			rel, err := filepath.Rel(helper, path)
			if err != nil {
				t.Fatal(err)
			}
			files[path] = "caller decoy: " + rel + "\n"
			writeCallerFile(t, path, files[path])
		}
		leaf := filepath.Join(dir, auditLeafName)
		auditMkdir(t, leaf)
		sentinel := filepath.Join(leaf, "caller-bytes")
		files[sentinel] = "caller directory payload"
		writeCallerFile(t, sentinel, files[sentinel])
		link := filepath.Join(dir, ".batch-ffffffffffffffff.tmp")
		if err := os.Symlink(sentinel, link); err != nil {
			t.Fatal(err)
		}
		links[link] = sentinel
	}
	return files, links
}

func auditLeaves(t *testing.T, tmp string) []string {
	t.Helper()
	entries, err := os.ReadDir(tmp)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		t.Fatal(err)
	}
	var leaves []string
	for _, entry := range entries {
		if entry.IsDir() && entry.Name() != auditLeafName && auditLeafShape.MatchString(entry.Name()) {
			leaves = append(leaves, entry.Name())
		}
	}
	return leaves
}

func auditRegularFiles(t *testing.T, root string, visit func(string, []byte)) {
	t.Helper()
	if err := filepath.WalkDir(root, func(path string, entry fs.DirEntry, err error) error {
		if err == nil && entry.Type().IsRegular() {
			raw, readErr := os.ReadFile(path)
			if readErr != nil {
				return readErr
			}
			visit(path, raw)
		}
		return err
	}); err != nil {
		t.Fatal(err)
	}
}

// Read only whole fixture records that are either published in spool/ or in a
// ready batch directory (spool/.tmp/<leaf>/ready/<id>/records.jsonl). Per
// Ruling 1, unready batches under building/ are discarded on restart.
func auditWholeRecords(t *testing.T, spool string, skip map[string]string, publishedOnly bool) map[string]spoolRecord {
	t.Helper()
	records := make(map[string]spoolRecord)
	auditRegularFiles(t, spool, func(path string, raw []byte) {
		if _, caller := skip[path]; caller {
			return
		}
		if publishedOnly && (filepath.Dir(path) != spool || !strings.HasSuffix(path, ".jsonl")) {
			return
		}
		if !publishedOnly && filepath.Dir(path) != spool {
			rel, err := filepath.Rel(spool, path)
			parts := strings.Split(filepath.ToSlash(rel), "/")
			if err != nil || len(parts) != 5 || parts[0] != ".tmp" || !auditLeafShape.MatchString(parts[1]) || parts[2] != "ready" || parts[4] != "records.jsonl" {
				return
			}
		}
		for {
			line, rest, complete := bytes.Cut(raw, []byte{'\n'})
			if !complete {
				break
			}
			var record spoolRecord
			if json.Unmarshal(line, &record) == nil && record.ID != "" && record.ChatJID != "" {
				records[record.ID] = record
			}
			raw = rest
		}
	})
	return records
}

// Stand in for a taker that takes only batches actually written by the fixture;
// caller decoys are kept for the ownership assertions.
func auditDrain(t *testing.T, helper string, skip map[string]string) (map[string]spoolRecord, map[string][]byte) {
	t.Helper()
	spool := filepath.Join(helper, "spool")
	records := auditWholeRecords(t, spool, skip, true)
	media := make(map[string][]byte)
	for _, record := range records {
		if record.MediaPath == "" {
			continue
		}
		if !filepath.IsLocal(record.MediaPath) || !strings.HasPrefix(record.MediaPath, "spool/") {
			t.Fatalf("bad media path in taken record %s: %q", record.ID, record.MediaPath)
		}
		path := filepath.Join(helper, record.MediaPath)
		if _, alreadyTaken := media[path]; alreadyTaken {
			continue
		}
		if _, caller := skip[path]; caller {
			t.Fatalf("bridge record claims caller file %s", path)
		}
		media[path] = handoverFileBytes(t, path)
		if err := os.Remove(path); err != nil {
			t.Fatal(err)
		}
	}
	for _, name := range handoverRecordNames(t, spool) {
		path := filepath.Join(spool, name)
		if _, caller := skip[path]; caller || !strings.HasSuffix(name, ".jsonl") {
			continue
		}
		if err := os.Remove(path); err != nil {
			t.Fatal(err)
		}
	}
	return records, media
}

func TestFourthAuditCrashRecoveryOwnsTaggedLeavesRatherThanNames(t *testing.T) {
	for _, cut := range []struct {
		point, mode string
		env         []string
	}{
		{point: "capture_status", mode: "capture"},
		{point: "readiness", mode: "capture"},
		{point: "group_names", mode: "capture"},
		{point: "media_waiting", mode: "capture", env: []string{"L7_DOOR_LOW_DISK=1"}},
		{point: "media_temp", mode: "capture"},
		{point: "batch_temp_before_sync", mode: "capture", env: []string{"L7_DOOR_KILL_ON_CALL=2"}},
		{point: "batch_temp_after_sync", mode: "capture"},
		{point: "spool_seq", mode: "capture"},
		{point: "pairing_qr", mode: "pair-only"},
		{point: "pairing_status", mode: "pair-only"},
		{point: "history_staging", mode: "pair-only"},
	} {
		t.Run(cut.point, func(t *testing.T) {
			helper := filepath.Join(t.TempDir(), "helper")
			planted, links := auditPlantDecoys(t, helper)
			if cut.mode == "capture" {
				seedPairedSession(t, helper)
			}
			scope := removalChat.String()
			assertKilledBySIGKILL(t, runKillChild(t, helper, scope, cut.mode, cut.point, cut.env...), cut.point)
			spool := filepath.Join(helper, "spool")
			whole := auditWholeRecords(t, spool, planted, false)
			tmp := filepath.Join(spool, ".tmp")
			auditRegularFiles(t, helper, func(path string, _ []byte) {
				if _, caller := planted[path]; caller || !strings.HasSuffix(path, ".tmp") {
					return
				}
				rel, err := filepath.Rel(tmp, path)
				leaf, _, inside := strings.Cut(filepath.ToSlash(rel), "/")
				if err != nil || !inside || !auditLeafShape.MatchString(leaf) {
					t.Errorf("bridge temp at the crash cut is outside the run leaf: %s", path)
				}
			})
			if cut.mode == "pair-only" {
				seedPairedSession(t, helper)
			}

			var records map[string]spoolRecord
			runDoorCapture(t, helper, scope, time.Now, testVolume, func(c *scriptedProviderClient, stop chan struct{}) {
				c.historyByDP["/v/t62/history-pair"] = &waHistorySync.HistorySync{
					Conversations: []*waHistorySync.Conversation{historyConversation(scope, "recovered-history")},
				}
				c.onConnect = func(_ *scriptedProviderClient) error {
					if got := auditLeaves(t, tmp); len(got) != 1 {
						t.Errorf("after recovery, at connect: live leaves = %v, want exactly one", got)
					}
					records, _ = auditDrain(t, helper, planted)
					close(stop)
					return nil
				}
			})
			if got := auditLeaves(t, tmp); len(got) != 0 {
				t.Errorf("after clean stop: leaves remain %v", got)
			}

			// The provider returns staged history after connecting. Take the
			// tail once the clean stop has flushed it.
			tail, _ := auditDrain(t, helper, planted)
			for id, record := range tail {
				records[id] = record
			}
			for id, before := range whole {
				if after, ok := records[id]; !ok || !reflect.DeepEqual(after, before) {
					t.Errorf("lost or altered whole record %s: before %+v, taken %+v", id, before, after)
				}
			}
			if cut.point == "history_staging" || cut.point == "pairing_status" {
				if _, ok := records["recovered-history"]; !ok {
					t.Error("the whole history notification was not recovered without a resend")
				}
			}
			var changed []string
			for path, want := range planted {
				if got, err := os.ReadFile(path); err != nil || string(got) != want {
					rel, _ := filepath.Rel(helper, path)
					changed = append(changed, rel)
				}
			}
			if len(changed) != 0 {
				t.Errorf("bridge changed or removed caller files: %v", changed)
			}
			for path, want := range links {
				if got, err := os.Readlink(path); err != nil || got != want {
					t.Errorf("caller link %s changed: %q, %v", path, got, err)
				}
			}
			// A planted directory counts once, as does a link without following
			// it. Its sentinel is only for the byte-preservation check.
			if got := readCaptureStatus(t, helper).UnrecognizedFiles; got != len(planted)+len(links) {
				t.Errorf("status counted %d caller entries, want %d", got, len(planted)+len(links))
			}
		})
	}
}

func TestFourthAuditAnUntaggedRequiredParentStopsTheBridge(t *testing.T) {
	helper := filepath.Join(t.TempDir(), "helper")
	seedPairedSession(t, helper)
	spool := filepath.Join(helper, "spool")
	auditOwnedParent(t, spool)
	tmp := filepath.Join(spool, ".tmp")
	auditMkdir(t, tmp)
	caller := filepath.Join(tmp, "caller-bytes")
	writeCallerFile(t, caller, "caller-owned parent")
	t.Setenv(stateDirEnv, helper)
	t.Setenv(allowedChatsEnv, removalChat.String())
	deps := defaultBridgeDeps()
	deps.checkWAVersion = nil
	stop := make(chan struct{})
	close(stop)
	deps.stop = stop
	connected := false
	deps.newClient = func(device *store.Device, _ waLog.Logger) providerClient {
		client := newScriptedClient(device)
		client.onConnect = func(_ *scriptedProviderClient) error {
			connected = true
			return nil
		}
		return client
	}
	if err := run([]string{"--capture-approved"}, deps); err == nil || !strings.Contains(err.Error(), ".tmp") || connected {
		t.Errorf("run must name the untagged spool/.tmp parent and stop before connecting; error = %v, connected = %t", err, connected)
	}
	entries, err := os.ReadDir(tmp)
	if err != nil || len(entries) != 1 || entries[0].Name() != "caller-bytes" {
		t.Errorf("bridge modified its caller-owned parent: %v, %v", entries, err)
	}
	if got := handoverFileBytes(t, caller); !reflect.DeepEqual(got, []byte("caller-owned parent")) {
		t.Errorf("caller bytes changed: %q", got)
	}
}
