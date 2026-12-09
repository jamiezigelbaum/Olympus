//go:build darwin || linux

package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/proto/waHistorySync"
	"go.mau.fi/whatsmeow/store"
	waLog "go.mau.fi/whatsmeow/util/log"
	"google.golang.org/protobuf/proto"
)

const l7ConfirmedLogout = "scripted provider confirmed logout"
const l7HistoryTitle = "Studio"
const l7NamedHistoryID = "made-up-named-history"
const l7ExitFixtureRoot = "L7_FIX_POINT_EXIT_ROOT"

type l7UnlinkProvider struct{ *seventhProvider }

func (c *l7UnlinkProvider) Logout(ctx context.Context) error {
	// whatsmeow client.go:761–779 confirms the remove-companion-device
	// request before deleting the local device, which uses the real store here.
	fmt.Fprintln(os.Stderr, l7ConfirmedLogout)
	return l7Intercept("scripted-provider/Delete", c.device.Delete)(ctx)
}

func l7FixPointDeps(scenario string) bridgeDeps {
	switch scenario {
	case "exit":
		return eighthDeps("live")
	case "unlink-offline":
		return seventhDeps("offline")
	case "live-name":
		return seventhDeps("live-name")
	}
	deps := seventhDeps("idle")
	newClient := deps.newClient
	deps.newClient = func(device *store.Device, log waLog.Logger) providerClient {
		return &l7UnlinkProvider{newClient(device, log).(*seventhProvider)}
	}
	return deps
}

func l7UnlinkReply(output string) string {
	for line := range strings.SplitSeq(output, "\n") {
		if json.Valid([]byte(line)) {
			return line
		}
	}
	return ""
}

func l7AssertUnlinkReply(t *testing.T, state, out string, err error, want string) {
	t.Helper()
	sessionPath := filepath.Join(state, sessionDBName)
	if _, err := os.Stat(sessionPath); err == nil {
		db, err := openSessionContainer(sessionPath)
		if err != nil {
			t.Fatal(err)
		}
		device, err := db.GetFirstDevice(context.Background())
		if err = errors.Join(err, closeContainer(db)); err != nil {
			t.Fatal(err)
		}
		if device != nil && device.ID != nil {
			t.Errorf("unlink left a linked device: %s", device.ID)
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		t.Fatal(err)
	}
	if db, err := openWaitingSQLite(state, false); err == nil {
		var count int
		err := db.QueryRow("SELECT count(*) FROM media_waiting").Scan(&count)
		if err = errors.Join(err, db.Close()); err != nil {
			t.Fatal(err)
		}
		if count != 0 {
			t.Errorf("unlink left %d waiting rows", count)
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		t.Fatal(err)
	}
	if files := eighthInboxFiles(state); len(files) != 0 {
		t.Errorf("unlink left inbox files: %v", files)
	}
	if _, err := os.Stat(filepath.Join(state, groupNamesFileName)); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("unlink left the old name snapshot: %v", err)
	}

	reply := l7UnlinkReply(out)
	confirmed := strings.Contains(out, l7ConfirmedLogout)
	if want == "" {
		want = `{"removed_here":true}`
		if confirmed {
			want = `{"unlinked":true}`
		}
	}
	if reply == `{"unlinked":true}` && !confirmed {
		t.Errorf("unlink claimed provider confirmation without a confirmation in this call")
	}
	var lastWrite string
	for line := range strings.SplitSeq(out, "\n") {
		if point, ok := strings.CutPrefix(line, seventhSuccessPrefix); ok && l7UnlinkWrite(point) {
			lastWrite = line
		}
	}
	if reply != "" && lastWrite != "" && strings.LastIndex(out, lastWrite) > strings.Index(out, reply) {
		t.Errorf("unlink replied before local removal finished")
	}
	if err != nil || reply != want || confirmed != (want == `{"unlinked":true}`) {
		t.Errorf("unlink exit/reply/confirmation = %v / %q / %t, want exit 0 / %s / %t",
			err, reply, confirmed, want, want == `{"unlinked":true}`)
	}
}

// These are durable effects of unlink, including SDK session deletion and
// cleanup of its run leaf. The trace also cuts the intervening read/close calls.
func l7UnlinkWrite(point string) bool {
	site, _, _ := strings.Cut(point, "#")
	return strings.HasPrefix(site, "unlink/") &&
		(strings.HasSuffix(site, "/Delete") || strings.HasSuffix(site, "/Exec") ||
			strings.Contains(site, "/Remove/")) || strings.HasSuffix(site, "/Remove/leaf-rmdir")
}

func TestL7FixPointUnlinkRepliesAndEveryCleanupCut(t *testing.T) {
	binary := l7BuildFaultBinary(t)
	for _, scenario := range []string{"online", "offline", "missing-database", "empty-database", "missing-folder"} {
		t.Run(scenario, func(t *testing.T) {
			seed := func(t *testing.T) string {
				t.Helper()
				state := filepath.Join(t.TempDir(), "helper")
				if scenario == "missing-folder" {
					return state
				}
				seventhSeedOldLink(t, state)
				switch scenario {
				case "missing-database":
					if err := os.Remove(filepath.Join(state, sessionDBName)); err != nil {
						t.Fatal(err)
					}
				case "empty-database":
					db, err := openSessionContainer(filepath.Join(state, sessionDBName))
					if err != nil {
						t.Fatal(err)
					}
					device, err := db.GetFirstDevice(context.Background())
					if err == nil {
						err = device.Delete(context.Background())
					}
					if err = errors.Join(err, closeContainer(db)); err != nil {
						t.Fatal(err)
					}
				}
				return state
			}
			run := func(t *testing.T, state, action, point string) (string, error) {
				t.Helper()
				provider := "fix-point-unlink-online"
				if scenario == "offline" {
					provider = "fix-point-unlink-offline"
				}
				return l7BridgeChild(t, binary, state, "unlink", provider, action, point)
			}
			state := seed(t)
			trace, err := run(t, state, "trace-after", "")
			want := `{"removed_here":true}`
			if scenario == "online" {
				want = `{"unlinked":true}`
			}
			t.Run("orderly", func(t *testing.T) { l7AssertUnlinkReply(t, state, trace, err, want) })
			if scenario == "missing-folder" {
				return
			}
			var calls []string
			first, last := -1, -1
			for line := range strings.SplitSeq(trace, "\n") {
				if point, ok := strings.CutPrefix(line, seventhSuccessPrefix); ok {
					if l7UnlinkWrite(point) {
						if first < 0 {
							first = len(calls)
						}
						last = len(calls)
					}
					calls = append(calls, point)
				}
			}
			if first < 0 || last <= first {
				t.Fatalf("unlink trace missed local writes:\n%s", trace)
			}
			for _, point := range calls[first : last+1] {
				t.Run("retry after "+point, func(t *testing.T) {
					t.Parallel()
					state := seed(t)
					out, err := run(t, state, "kill-after", point)
					assertKilledBySIGKILL(t, err, point)
					if !strings.Contains(out, l7FaultPrefix+point+"\n") || l7UnlinkReply(out) != "" {
						t.Fatalf("expected interruption at %s before any reply:\n%s", point, out)
					}
					out, err = run(t, state, "trace-after", "")
					l7AssertUnlinkReply(t, state, out, err, "")
				})
			}
		})
	}
}

func l7ReadyRecords(state string) []string {
	files, err := filepath.Glob(filepath.Join(state, spoolDirName, spoolTmpDirName, "*", "ready", "*", "records.jsonl"))
	if err != nil {
		panic(err)
	}
	return files
}

func l7ExitAndRestart(t *testing.T, state string) int {
	t.Helper()
	binary := l7BuildFaultBinary(t)
	probe := filepath.Join(t.TempDir(), "probe")
	seedPairedSession(t, probe)
	trace, err := l7BridgeChild(t, binary, probe, "capture-approved", "fix-point-exit", "trace", "")
	if err != nil {
		t.Fatalf("trace of ordinary capture failed: %v\n%s", err, trace)
	}
	var counterReplace string
	for point, canFail := range l7ReadTrace(trace) {
		if canFail && strings.HasPrefix(point, "counter/") && strings.HasSuffix(point, "/Rename/"+spoolSeqName) {
			counterReplace = point
		}
	}
	if counterReplace == "" {
		t.Fatalf("capture did not reach counter replacement:\n%s", trace)
	}
	seedPairedSession(t, state)
	out, err := l7BridgeChild(t, binary, state, "capture-approved", "fix-point-exit", "enospc", counterReplace)
	if !l7ReportsError(out, err) || !strings.Contains(out, l7FaultPrefix+counterReplace+"\n") ||
		!strings.Contains(out, "ready records at refusal: 1\n") {
		t.Fatalf("capture did not exit orderly after refusing the ready batch's counter: %v\n%s", err, out)
	}
	left := len(l7ReadyRecords(state))
	for range 2 {
		seventhClean(t, binary, state, "capture-approved", "idle")
	}
	if leaves := sixthLeafNames(t, filepath.Join(state, spoolDirName, spoolTmpDirName)); len(leaves) != 0 {
		t.Errorf("restart/empty orderly exit left temporary leaves: %v", leaves)
	}
	return left
}

func TestL7FixPointExitKeepsReadyBatchForRestart(t *testing.T) {
	state := filepath.Join(t.TempDir(), "helper")
	if left := l7ExitAndRestart(t, state); left != 1 {
		t.Errorf("orderly exit left %d ready batches, want the one already ready at ENOSPC", left)
	}
	var ids []string
	for _, record := range readAllHandoverRecords(t, filepath.Join(state, spoolDirName)) {
		ids = append(ids, record.ID)
	}
	if len(ids) != 1 || ids[0] != eighthLiveID {
		t.Errorf("restart published IDs %v, want [%s] exactly once", ids, eighthLiveID)
	}
}

func TestL7FixPointExitConnectorFixture(t *testing.T) {
	root := os.Getenv(l7ExitFixtureRoot)
	if root == "" {
		t.Skip("connector subprocess only")
	}
	// The connector asserts delivery. Keep its input even on a bridge that
	// lost the record so its own assertion exposes that loss.
	l7ExitAndRestart(t, filepath.Join(root, "helper"))
}

func TestL7FixPointHistoryOnlyFillsMissingGroupName(t *testing.T) {
	binary := l7BuildFaultBinary(t)
	for _, tc := range []struct {
		name  string
		roads []string
		want  string
	}{
		{"live then history", []string{"live", "history"}, sixthNewName},
		{"history then live", []string{"history", "live"}, sixthNewName},
		{"history alone", []string{"history"}, l7HistoryTitle},
	} {
		t.Run(tc.name, func(t *testing.T) {
			state := filepath.Join(t.TempDir(), "helper")
			seedPairedSession(t, state)
			for _, road := range tc.roads {
				if road == "live" {
					if out, err := l7BridgeChild(t, binary, state, "capture-approved", "fix-point-live-name", "", ""); err != nil {
						t.Fatalf("live rename: %v\n%s", err, out)
					}
					continue
				}
				conv := historyConversation(sixthNameChat.String(), l7NamedHistoryID)
				conv.Name = proto.String(l7HistoryTitle)
				raw, err := proto.Marshal(&waHistorySync.HistorySync{
					SyncType:      waHistorySync.HistorySync_FULL.Enum(),
					Conversations: []*waHistorySync.Conversation{conv},
				})
				if err != nil {
					t.Fatal(err)
				}
				l7Write(t, filepath.Join(filepath.Dir(state), "provider.pb"), raw)
				if err := keepHistorySyncNotification(state, "fix-point-name", &waE2E.HistorySyncNotification{DirectPath: proto.String(seventhHistoryURL)}); err != nil {
					t.Fatal(err)
				}
				seventhClean(t, binary, state, "capture-approved", "idle")
			}
			foundHistory := false
			for _, rec := range readAllHandoverRecords(t, filepath.Join(state, spoolDirName)) {
				foundHistory = foundHistory || rec.ID == l7NamedHistoryID
			}
			if !foundHistory {
				t.Fatal("the named history conversation never reached the hand-over")
			}
			raw, err := os.ReadFile(filepath.Join(state, groupNamesFileName))
			if err != nil {
				t.Fatal(err)
			}
			var snapshot struct{ Groups map[string]string }
			if err := json.Unmarshal(raw, &snapshot); err != nil {
				t.Fatal(err)
			}
			if name := snapshot.Groups[sixthNameChat.String()]; name != tc.want {
				t.Errorf("saved group name = %q, want %q", name, tc.want)
			}
		})
	}
}
