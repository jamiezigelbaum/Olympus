//go:build darwin || linux

package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/proto/waHistorySync"
	"go.mau.fi/whatsmeow/store"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
	waLog "go.mau.fi/whatsmeow/util/log"
	"google.golang.org/protobuf/proto"
)

const l7FixtureEnv = "L7_FAULT_FIXTURE"
const l7HistoryPath = "/made-up/history"
const l7PairHistoryPath = "/made-up/pair-history"
const l7WaitingPath = "/made-up/waiting"
const l7WaitingBytes = "made-up waiting audio"

func l7Write(t *testing.T, path string, body []byte) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, body, 0o600); err != nil {
		t.Fatal(err)
	}
}

func l7MainDeps() bridgeDeps {
	scenario := os.Getenv(l7FixtureEnv)
	if name, ok := strings.CutPrefix(scenario, "fix-point-"); ok {
		seventhObserveCalls = true
		return l7FixPointDeps(name)
	}
	if name, ok := strings.CutPrefix(scenario, "eighth-"); ok {
		seventhObserveCalls = true
		return eighthDeps(name)
	}
	if strings.HasPrefix(scenario, "seventh-") {
		seventhObserveCalls = true
		return seventhDeps(strings.TrimPrefix(scenario, "seventh-"))
	}
	mode := os.Args[1]
	free := uint64(1)
	if scenario == "drain" || scenario == "room" {
		free = testVolume
	}
	publishedName := make(chan struct{}, 1)
	deps := sixthBridge(func(c *scriptedProviderClient) {
		c.historyByDP[l7HistoryPath] = &waHistorySync.HistorySync{
			Conversations: []*waHistorySync.Conversation{historyConversation(removalChat.String(), "l7-kept-history")},
		}
		c.mediaBytes[l7WaitingPath] = []byte(l7WaitingBytes)
		switch {
		case scenario == "name-order":
			c.emit(&events.GroupInfo{JID: sixthNameChat, Name: &types.GroupName{Name: sixthNewName}})
			// Give the live name time to publish before Connect returns.
			// A writer that defers publication until connected can still proceed.
			select {
			case <-publishedName:
			case <-time.After(2 * time.Second):
			}
		case scenario == "drain":
			c.emit(textEvent(removalChat, "l7-after-restart", "made-up later message"))
		case mode == "--capture-approved":
			c.emit(&events.GroupInfo{JID: sixthNameChat, Name: &types.GroupName{Name: sixthNewName}})
			if scenario != "room" {
				c.emit(doorAudioEvent(removalChat, "l7-new-waiting", l7WaitingPath, len(l7WaitingBytes)))
			}
		case mode == "--pair-only":
			c.emit(&events.Message{
				Info: types.MessageInfo{ID: "l7-pair-history", MessageSource: types.MessageSource{IsFromMe: true}},
				Message: &waE2E.Message{ProtocolMessage: &waE2E.ProtocolMessage{
					HistorySyncNotification: &waE2E.HistorySyncNotification{DirectPath: proto.String(l7PairHistoryPath)},
				}},
			})
		}
	}, free)
	deps.space = func(dir string) (uint64, uint64, error) {
		// Exercise the real disk probe, with a deterministic free-space result
		// for the fixture regardless of the developer's volume size.
		_, _, err := volumeSpace(dir)
		return free, testVolume, err
	}
	if scenario == "offline" {
		deps.newClient = func(device *store.Device, _ waLog.Logger) providerClient {
			client := newScriptedClient(device)
			client.onConnect = func(*scriptedProviderClient) error {
				return errors.New("made-up provider is offline")
			}
			return client
		}
	}
	if mode != "--capture-approved" {
		deps.stop = nil
	}
	if scenario == "name-order" {
		deps.writeHook = func(point string) {
			if point == "batch_after_record_move" {
				select {
				case publishedName <- struct{}{}:
				default:
				}
			}
		}
	}
	return deps
}

func TestL7FaultMainChild(t *testing.T) {
	if os.Getenv(l7FixtureEnv) == "" {
		t.Skip("bridge fault subprocess only")
	}
	if !l7OverlayActive {
		t.Fatal("fault subprocess requires the overlay's scripted provider")
	}
	mode := os.Getenv("L7_FAULT_MODE")
	l7Action = os.Getenv("L7_FAULT_ACTION")
	l7Target = os.Getenv("L7_FAULT_TARGET")
	os.Args = []string{os.Args[0], "--" + mode}
	main()
}

func l7BridgeChild(t *testing.T, binary, state, mode, scenario, action, point string) (string, error) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, binary, "-test.run=^TestL7FaultMainChild$")
	scope := removalChat.String() + "," + sixthNameChat.String()
	if scenario == "community-scope" {
		scope += ",kind:community"
	}
	if strings.HasPrefix(scenario, "seventh-scope-") {
		scope = "kind:community"
	}
	if scenario == "eighth-scope-error" {
		scope = removalChat.String() + ",kind:community"
	}
	cmd.Env = append(os.Environ(),
		stateDirEnv+"="+state, allowedChatsEnv+"="+scope,
		l7FixtureEnv+"="+scenario, "L7_FAULT_MODE="+mode, "L7_FAULT_ACTION="+action, "L7_FAULT_TARGET="+point)
	out, err := cmd.CombinedOutput()
	if ctx.Err() != nil {
		t.Fatalf("%s/%s/%s timed out: %s", mode, action, point, out)
	}
	return string(out), err
}

func l7SeedCrash(t *testing.T, state string) {
	t.Helper()
	seedPairedSession(t, state)
	// Use a real producer and die after promotion, before publishing its media
	// batch. These records and bytes existed before each matrix fault.
	sixthChild(t, state, removalChat.String(), "TestSixthPublishCrashFixture", sixthPublishCutEnv+"=after-ready")
	spool := filepath.Join(state, spoolDirName)
	names := handoverRecordNames(t, spool)
	if len(names) != 1 {
		t.Fatalf("want one published primer, got %v", names)
	}
	if err := os.Rename(filepath.Join(spool, names[0]), filepath.Join(spool, "00000000000000000009.jsonl")); err != nil {
		t.Fatal(err)
	}
	l7Write(t, spoolSeqPath(state), []byte("9\n"))
	tmp := filepath.Join(spool, spoolTmpDirName)
	leaves := sixthLeafNames(t, tmp)
	if len(leaves) != 1 {
		t.Fatalf("want one interrupted producer leaf, got %v", leaves)
	}
	if err := keepHistorySyncNotification(state, "fixture", &waE2E.HistorySyncNotification{DirectPath: proto.String(l7HistoryPath)}); err != nil {
		t.Fatal(err)
	}
	db, err := openWaitingSQLite(state, true)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	entry, err := json.Marshal(waitingMediaEntry{
		ID: "l7-old-waiting", ChatJID: removalChat.String(), SenderJID: removalChat.String(),
		Timestamp: "2026-12-08T10:00:00Z", MediaType: "audio", MediaMime: "audio/ogg",
		MediaSizeBytes: int64(len(l7WaitingBytes)), MediaDirectPath: l7WaitingPath,
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec("INSERT INTO media_waiting (chat_jid, msg_id, entry_json) VALUES (?, ?, ?)",
		removalChat.String(), "l7-old-waiting", string(entry)); err != nil {
		t.Fatal(err)
	}
}

func l7CopySeed(t *testing.T, seed, state, scenario string) {
	t.Helper()
	if err := os.CopyFS(state, os.DirFS(seed)); err != nil {
		t.Fatal(err)
	}
	if scenario == "first-waiting" {
		if err := os.Remove(filepath.Join(state, waitingDBName)); err != nil {
			t.Fatal(err)
		}
	}
	if scenario == "community-scope" {
		// A non-approved group reaches the paged scope cleanup. The original
		// waiting row is approved explicitly and must survive the fault.
		db, err := openWaitingSQLite(state, false)
		if err != nil {
			t.Fatal(err)
		}
		defer db.Close()
		if _, err := db.Exec("INSERT INTO media_waiting (chat_jid, msg_id, entry_json) VALUES (?, ?, ?)",
			"120363000000000022@g.us", "l7-out-of-scope", "{}"); err != nil {
			t.Fatal(err)
		}
	}
}

func l7CleanRestart(t *testing.T, binary, state string) {
	t.Helper()
	// Restore only the synthetic login. Unlink may have removed the device
	// row or its database and capture requires a paired session to drain.
	seedPairedSession(t, state)
	if output, err := l7BridgeChild(t, binary, state, "capture-approved", "drain", "", ""); err != nil {
		t.Fatalf("clean restart failed: %v\n%s", err, output)
	}
}

func l7CheckAfterDrain(t *testing.T, state string, expectHistory, expectWaiting bool) {
	t.Helper()
	spool := filepath.Join(state, spoolDirName)
	records := readAllHandoverRecords(t, spool)
	var order []string
	found := make(map[string]bool)
	newerName := false
	wantMedia := map[string]string{
		"voice-1": sixthVoice + " voice-1", "voice-2": sixthVoice + " voice-2",
		"l7-old-waiting": l7WaitingBytes, "l7-new-waiting": l7WaitingBytes,
	}
	for _, record := range records {
		if record.ChatJID == sixthNameChat.String() {
			if newerName && record.ChatName == "Old Workshop" {
				t.Error("name order: old title followed the new one")
			}
			newerName = newerName || record.ChatName == sixthNewName
		}
		switch record.ID {
		case "primer", "voice-1", "voice-2", "l7-after-restart":
			order = append(order, record.ID)
			found[record.ID] = true
		case "l7-kept-history":
			found[record.ID] = true
		}
		want := wantMedia[record.ID]
		if want != "" && record.MediaPath != "" {
			got, err := os.ReadFile(filepath.Join(state, filepath.FromSlash(record.MediaPath)))
			if err != nil || string(got) != want {
				t.Errorf("media for %s: bytes=%q error=%v", record.ID, got, err)
			} else {
				found[record.ID+"/media"] = true
			}
		}
	}
	wantOrder := []string{"primer", "voice-1", "voice-2", "l7-after-restart"}
	if !slices.Equal(order, wantOrder) {
		t.Errorf("record creation order: got %v, want %v", order, wantOrder)
	}
	for _, id := range []string{"voice-1", "voice-2"} {
		if !found[id+"/media"] {
			t.Errorf("lost staged media for %s", id)
		}
	}
	if leaves := sixthLeafNames(t, filepath.Join(spool, spoolTmpDirName)); len(leaves) != 0 {
		t.Errorf("earlier bridge leaves remain: %v", leaves)
	}
	if expectHistory && !found["l7-kept-history"] && !l7HistoryStillKept(t, state) {
		t.Error("lost the preexisting kept history notification")
	}
	if expectWaiting && !found["l7-old-waiting/media"] && !l7WaitingStillKept(t, state, "l7-old-waiting") {
		t.Error("lost the preexisting waiting entry and its media")
	}
	for _, record := range records {
		if record.ID == "l7-new-waiting" && record.DownloadStatus == mediaWaitingStatus &&
			!found["l7-new-waiting/media"] && !l7WaitingStillKept(t, state, record.ID) {
			t.Error("published waiting_for_disk but lost the deferred download entry")
			break
		}
	}
}

func l7HistoryStillKept(t *testing.T, state string) bool {
	t.Helper()
	found := false
	for _, parent := range []string{filepath.Join(state, historyPendingDir), filepath.Join(state, spoolDirName, spoolTmpDirName)} {
		err := filepath.WalkDir(parent, func(path string, entry fs.DirEntry, err error) error {
			if err != nil || entry.IsDir() {
				return err
			}
			raw, err := os.ReadFile(path)
			if err == nil {
				if notif, derr := decodeHistoryFrame(raw); derr == nil && notif.GetDirectPath() == l7HistoryPath {
					found = true
				}
			}
			return err
		})
		if err != nil && !errors.Is(err, os.ErrNotExist) {
			t.Fatal(err)
		}
	}
	return found
}

func l7WaitingStillKept(t *testing.T, state, id string) bool {
	t.Helper()
	db, err := openWaitingSQLite(state, false)
	if errors.Is(err, os.ErrNotExist) {
		return false
	}
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	var raw []byte
	err = db.QueryRow("SELECT entry_json FROM media_waiting WHERE chat_jid = ? AND msg_id = ?",
		removalChat.String(), id).Scan(&raw)
	if errors.Is(err, sql.ErrNoRows) {
		return false
	}
	if err != nil {
		t.Fatal(err)
	}
	var entry waitingMediaEntry
	if err := json.Unmarshal(raw, &entry); err != nil {
		t.Fatal(err)
	}
	return entry.ID == id && entry.MediaDirectPath == l7WaitingPath && entry.MediaSizeBytes == int64(len(l7WaitingBytes))
}

func l7ReportsError(output string, err error) bool {
	var exit *exec.ExitError
	if errors.As(err, &exit) && exit.ExitCode() == 1 &&
		!strings.Contains(output, "--- FAIL:") && !strings.Contains(output, "olympus-whatsapp-bridge: unlink_offline") {
		return true // main/fatal writer exit, independently of the injection receipt
	}
	for _, line := range strings.Split(output, "\n") {
		if !strings.HasPrefix(line, l7FaultPrefix) &&
			strings.Contains(strings.ToLower(line), "no space left on device") {
			return true
		}
	}
	return false
}

func l7ReadTrace(output string) map[string]bool {
	points := make(map[string]bool)
	for _, line := range strings.Split(output, "\n") {
		if after, ok := strings.CutPrefix(line, l7TracePrefix); ok {
			canFail, point, _ := strings.Cut(after, " ")
			points[point] = canFail == "true"
		}
	}
	return points
}

func TestL7DurabilityFaultMatrix(t *testing.T) {
	binary := l7BuildFaultBinary(t)
	seed := filepath.Join(t.TempDir(), "seed")
	l7SeedCrash(t, seed)
	// Each workload discovers its own paths. Replay each distinct point once
	// per mode, even when different workloads traverse the same call site.
	covered := make(map[string]bool)
	for _, workload := range []struct {
		mode, scenario string
		roads          []string
	}{
		{"capture-approved", "low", []string{"settle", "publish", "name-write", "counter", "kept-history", "waiting-write"}},
		{"capture-approved", "first-waiting", []string{"settle", "publish", "name-write", "counter", "kept-history", "waiting-write"}},
		{"capture-approved", "room", []string{"settle", "publish", "name-write", "counter", "kept-history", "waiting-write"}},
		{"capture-approved", "community-scope", []string{"waiting-write"}},
		{"pair-only", "low", []string{"settle", "publish", "counter", "kept-history"}},
		{"list-chats", "low", []string{"settle", "publish", "counter"}},
		{"unlink", "low", []string{"settle", "publish", "counter", "unlink"}},
		{"unlink", "offline", []string{"settle", "publish", "counter", "unlink"}},
	} {
		t.Run(workload.mode+"/"+workload.scenario, func(t *testing.T) {
			baseline := filepath.Join(t.TempDir(), "helper")
			l7CopySeed(t, seed, baseline, workload.scenario)
			output, err := l7BridgeChild(t, binary, baseline, workload.mode, workload.scenario, "trace", "")
			if err != nil && !(workload.scenario == "offline" && strings.Contains(output, "olympus-whatsapp-bridge: unlink_offline")) {
				t.Fatalf("fault-free trace failed: %v\n%s", err, output)
			}
			points := l7ReadTrace(output)
			var ordered []string
			for point := range points {
				road, _, _ := strings.Cut(point, "/")
				if slices.Contains(workload.roads, road) {
					ordered = append(ordered, point)
				}
			}
			slices.Sort(ordered)
			for _, road := range workload.roads {
				if !slices.ContainsFunc(ordered, func(point string) bool { return strings.HasPrefix(point, road+"/") }) {
					t.Errorf("no calls covered for %s", road)
				}
			}
			for _, point := range ordered {
				key := workload.mode + "/" + point
				if covered[key] {
					continue
				}
				covered[key] = true
				t.Logf("covered %s (ENOSPC=%t, SIGKILL=true)", point, points[point])
				for _, action := range []string{"enospc", "kill"} {
					if action == "enospc" && !points[point] {
						continue // this API has no error return or separate error observer.
					}
					t.Run(action+"/"+point, func(t *testing.T) {
						t.Parallel()
						var state, out string
						var err error
						receipt := l7FaultPrefix + point + "\n"
						// Status and name writes can race to create their shared
						// staging directory. Retry only when an otherwise
						// successful run never reached the fault, on a fresh copy.
						for attempt := 0; attempt < 5; attempt++ {
							state = filepath.Join(t.TempDir(), "helper")
							l7CopySeed(t, seed, state, workload.scenario)
							out, err = l7BridgeChild(t, binary, state, workload.mode, workload.scenario, action, point)
							if err != nil || strings.Contains(out, receipt) {
								break
							}
						}
						if !strings.Contains(out, receipt) {
							t.Fatalf("fault did not reach %s: %v\n%s", point, err, out)
						}
						if action == "kill" {
							assertKilledBySIGKILL(t, err, point)
						} else if !l7ReportsError(out, err) {
							t.Errorf("ENOSPC was swallowed at %s (exit %v)\n%s", point, err, out)
						}
						l7CleanRestart(t, binary, state)
						l7CheckAfterDrain(t, state, workload.mode != "unlink", workload.mode != "unlink" && workload.scenario != "first-waiting")
					})
				}
			}
		})
	}
}

func TestL7ConnectorFaultFixture(t *testing.T) {
	root := os.Getenv("L7_CONNECTOR_FAULT_STATE")
	if root == "" {
		t.Skip("connector sync subprocess only")
	}
	binary := l7BuildFaultBinary(t)
	for _, scenario := range []string{"name-order", "publish-kill", "unlink-counter"} {
		t.Run(scenario, func(t *testing.T) {
			l7PrepareConnectorFixture(t, binary, filepath.Join(root, scenario), scenario)
		})
	}
}

func l7PrepareConnectorFixture(t *testing.T, binary, state, scenario string) {
	t.Helper()
	switch scenario {
	case "name-order":
		seedPairedSession(t, state)
		l7Write(t, filepath.Join(state, "group-names.json"),
			fmt.Appendf(nil, `{"version":1,"groups":{"%s":"Old Workshop"}}`, sixthNameChat))
		if out, err := l7BridgeChild(t, binary, state, "capture-approved", scenario, "", ""); err != nil {
			t.Fatalf("name race fixture: %v\n%s", err, out)
		}
	case "publish-kill":
		l7SeedCrash(t, state)
		probe := filepath.Join(t.TempDir(), "probe")
		l7CopySeed(t, state, probe, "low")
		trace, err := l7BridgeChild(t, binary, probe, "list-chats", "low", "trace", "")
		if err != nil {
			t.Fatalf("trace record move: %v\n%s", err, trace)
		}
		var candidates []string
		for point := range l7ReadTrace(trace) {
			if strings.HasPrefix(point, "publish/") && strings.HasSuffix(point, "/Rename/record-file") {
				candidates = append(candidates, point)
			}
		}
		if len(candidates) != 1 {
			t.Fatalf("expected one record move in list-chats settlement, got %v", candidates)
		}
		point := candidates[0]
		out, err := l7BridgeChild(t, binary, state, "list-chats", "low", "kill", point)
		if !strings.Contains(out, l7FaultPrefix+point+"\n") {
			t.Fatalf("missed record move: %v\n%s", err, out)
		}
		assertKilledBySIGKILL(t, err, point)
		l7CleanRestart(t, binary, state)
	case "unlink-counter":
		l7SeedCrash(t, state)
		if out, err := l7BridgeChild(t, binary, state, "unlink", "low", "", ""); err != nil {
			t.Fatalf("unlink fixture: %v\n%s", err, out)
		}
		l7CleanRestart(t, binary, state)
	default:
		t.Fatalf("unknown connector fixture %q", scenario)
	}
}
