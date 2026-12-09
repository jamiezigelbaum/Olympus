//go:build darwin || linux

package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"go.mau.fi/whatsmeow/types"
)

type seventhCut struct {
	Action string
	Point  string
}

func seventhCuts(trace string, include func(string) bool) []seventhCut {
	var result []seventhCut
	for point, canFail := range l7ReadTrace(trace) {
		if canFail && include(point) {
			result = append(result, seventhCut{"enospc", point})
		}
	}
	seen := make(map[string]bool)
	for _, line := range strings.Split(trace, "\n") {
		point, ok := strings.CutPrefix(line, seventhSuccessPrefix)
		if ok && include(point) && !seen[point] {
			result = append(result, seventhCut{"kill-after", point})
			seen[point] = true
		}
	}
	slices.SortFunc(result, func(a, b seventhCut) int { return strings.Compare(a.Point+"/"+a.Action, b.Point+"/"+b.Action) })
	return result
}

// The functional cuts still exercise every close. The structural checker
// governs which read-only closes can discard their result.
func seventhRequiresReport(cut seventhCut) bool {
	return cut.Action == "enospc" && !strings.HasSuffix(cut.Point, "/Close") &&
		!strings.HasSuffix(cut.Point, "/DeleteMedia")
}

func seventhCutRun(t *testing.T, binary, state, mode, scenario string, cut seventhCut) (string, error) {
	t.Helper()
	out, err := seventhRun(t, binary, state, mode, scenario, cut.Action, cut.Point)
	if !strings.Contains(out, l7FaultPrefix+cut.Point+"\n") {
		t.Fatalf("%s/%s missed %s %s: %v\n%s", mode, scenario, cut.Action, cut.Point, err, out)
	}
	if cut.Action == "kill-after" {
		assertKilledBySIGKILL(t, err, cut.Point)
	}
	return out, err
}

func TestL7SeventhDirectoryCallsRecoverInEveryMode(t *testing.T) {
	binary := l7BuildFaultBinary(t)
	for _, mode := range []string{"capture-approved", "pair-only", "list-chats", "unlink"} {
		for _, layout := range []string{"cold-parent", "earlier-leaf"} {
			t.Run(mode+"/"+layout, func(t *testing.T) {
				seed := func(state string) {
					seedPairedSession(t, state)
					if layout == "earlier-leaf" {
						if _, err := createTaggedLeaf(state, spoolTmpRel); err != nil {
							t.Fatal(err)
						}
					}
				}
				probe := filepath.Join(t.TempDir(), "helper")
				seed(probe)
				trace, err := seventhRun(t, binary, probe, mode, "idle", "trace-after", "")
				if err != nil {
					t.Fatalf("trace %s: %v\n%s", mode, err, trace)
				}
				cuts := seventhCuts(trace, func(point string) bool {
					return strings.HasPrefix(point, "settle/") && strings.Contains(point, "helper_fs.go:")
				})
				if len(cuts) == 0 {
					t.Fatal("no directory calls discovered")
				}
				for _, cut := range cuts {
					t.Run(cut.Action+"/"+cut.Point, func(t *testing.T) {
						t.Parallel()
						state := filepath.Join(t.TempDir(), "helper")
						seed(state)
						out, err := seventhCutRun(t, binary, state, mode, "idle", cut)
						if seventhRequiresReport(cut) && !l7ReportsError(out, err) {
							t.Errorf("%s treated failed directory call as success", cut.Point)
						}
						seventhClean(t, binary, state, "pair-only", "idle")
						seventhClean(t, binary, state, "capture-approved", "next")
						if leaves := sixthLeafNames(t, filepath.Join(state, spoolDirName, spoolTmpDirName)); len(leaves) != 0 {
							t.Errorf("restart stranded bridge leaves %v after %s", leaves, cut.Point)
						}
					})
				}
			})
		}
	}
}

func TestL7SeventhPartialTagIsAnUnfinishedMake(t *testing.T) {
	binary := l7BuildFaultBinary(t)
	for _, mode := range []string{"capture-approved", "pair-only", "list-chats", "unlink"} {
		for _, place := range []string{"fixed", "generated"} {
			t.Run(mode+"/"+place, func(t *testing.T) {
				state := filepath.Join(t.TempDir(), "helper")
				seedPairedSession(t, state)
				spool := filepath.Join(state, spoolDirName)
				incomplete := spool
				if place == "generated" {
					parent, err := ensureTaggedParent(state, spoolDirName, spoolTmpDirName)
					if err != nil {
						t.Fatal(err)
					}
					if err := parent.Close(); err != nil {
						t.Fatal(err)
					}
					incomplete = filepath.Join(spool, spoolTmpDirName, strings.Repeat("a", 32))
				}
				l7Write(t, filepath.Join(incomplete, bridgeDirTagName), []byte(bridgeDirTagContent[:len(bridgeDirTagContent)/2]))
				seventhClean(t, binary, state, mode, "idle")
				if place == "fixed" {
					raw, err := os.ReadFile(filepath.Join(incomplete, bridgeDirTagName))
					if err != nil || string(raw) != bridgeDirTagContent {
						t.Errorf("fixed parent tag was not completed: %q, %v", raw, err)
					}
				} else if _, err := os.Stat(incomplete); !errors.Is(err, os.ErrNotExist) {
					t.Errorf("generated leaf with an incomplete tag survived settlement: %v", err)
				}
			})
		}
	}
}

func TestL7SeventhIncomingHistoryUsesOneManualRoad(t *testing.T) {
	binary := l7BuildFaultBinary(t)
	for _, mode := range []string{"capture-approved", "pair-only", "list-chats", "unlink"} {
		for _, kind := range []string{"incoming-inline", "incoming-remote"} {
			t.Run(mode+"/"+kind, func(t *testing.T) {
				state := filepath.Join(t.TempDir(), "helper")
				seedPairedSession(t, state)
				if kind == "incoming-remote" {
					seventhSeedProviderBlob(t, state, 3)
				}
				out := seventhClean(t, binary, state, mode, kind)
				if strings.Contains(out, seventhObservation+"automatic history download") {
					t.Error("SDK automatically handled incoming history and could retire its provider copy before ready")
				}
			})
		}
	}
}

func TestL7SeventhScopeOnlyConnectedDenialRetiresWaitingRow(t *testing.T) {
	binary := l7BuildFaultBinary(t)
	for _, scenario := range []string{"scope-error", "scope-no"} {
		t.Run(scenario, func(t *testing.T) {
			state := filepath.Join(t.TempDir(), "helper")
			seedPairedSession(t, state)
			seventhSeedWaiting(t, state, seventhGroup)
			out := seventhClean(t, binary, state, "capture-approved", scenario)
			if strings.Contains(out, "connected=false") || !strings.Contains(out, "connected=true") {
				t.Errorf("membership must be asked while connected; observations:\n%s", out)
			}
			if strings.Contains(out, seventhObservation+"fetch ") {
				t.Error("fetched media without approval")
			}
			db, err := openWaitingSQLite(state, false)
			if err != nil {
				t.Fatal(err)
			}
			var count int
			err = db.QueryRow("SELECT count(*) FROM media_waiting WHERE chat_jid = ? AND msg_id = ?",
				seventhGroup.String(), seventhRow).Scan(&count)
			if err = errors.Join(err, db.Close()); err != nil {
				t.Fatal(err)
			}
			if got, want := count == 1, scenario == "scope-error"; got != want {
				t.Errorf("waiting row retained = %t, want %t", got, want)
			}
		})
	}
}

func seventhSeedOldLink(t *testing.T, state string) types.JID {
	t.Helper()
	jid := seedPairedSession(t, state)
	seventhSeedHistory(t, state, false, 3)
	seventhSeedWaiting(t, state, removalChat)
	l7Write(t, filepath.Join(state, "group-names.json"),
		fmt.Appendf(nil, `{"version":1,"groups":{"%s":"Old link title"}}`, sixthNameChat))
	return jid
}

func seventhCutsBeforeUnlinkRetirement(trace string) []seventhCut {
	offset := 0
	for line := range strings.SplitAfterSeq(trace, "\n") {
		point, ok := strings.CutPrefix(strings.TrimSuffix(line, "\n"), seventhSuccessPrefix+"unlink/")
		if ok && (strings.HasSuffix(point, "/Logout") || strings.HasSuffix(point, "/Delete")) {
			// The trace logs each call before its success marker. A fault at
			// Delete leaves the device in place, while a fault at Logout
			// falls back to local Delete.
			return seventhCuts(trace[:offset], func(point string) bool {
				return strings.HasPrefix(point, "unlink/") && !strings.HasSuffix(point, "/Logout")
			})
		}
		offset += len(line)
	}
	return nil
}

func TestL7SeventhUnlinkInterruptionCannotCrossIntoNextLink(t *testing.T) {
	binary := l7BuildFaultBinary(t)
	for _, scenario := range []string{"idle", "offline", "missing-session"} {
		t.Run(scenario, func(t *testing.T) {
			seed := func(t *testing.T, state string) types.JID {
				t.Helper()
				jid := seventhSeedOldLink(t, state)
				if scenario == "missing-session" {
					if err := os.Remove(filepath.Join(state, sessionDBName)); err != nil {
						t.Fatal(err)
					}
				}
				return jid
			}
			probe := filepath.Join(t.TempDir(), "helper")
			seed(t, probe)
			trace, _ := seventhRun(t, binary, probe, "unlink", scenario, "trace-after", "")
			beforeRetirement := seventhCutsBeforeUnlinkRetirement(trace)
			cuts := seventhCuts(trace, func(point string) bool { return strings.HasPrefix(point, "unlink/") })
			if len(cuts) == 0 {
				t.Fatal("no unlink calls discovered")
			}
			for _, cut := range cuts {
				t.Run(cut.Action+"/"+cut.Point, func(t *testing.T) {
					t.Parallel()
					state := filepath.Join(t.TempDir(), "helper")
					jid := seed(t, state)
					out, err := seventhCutRun(t, binary, state, "unlink", scenario, cut)
					if cut.Action == "enospc" && strings.HasSuffix(cut.Point, "/Logout") {
						if reply := l7UnlinkReply(out); err != nil || reply != `{"removed_here":true}` {
							t.Errorf("unlink after failed %s: reply = %q, err = %v, want removed_here with exit 0", cut.Point, reply, err)
						}
					} else if seventhRequiresReport(cut) && (err == nil || strings.Contains(out, `{"unlinked":true}`)) {
						t.Errorf("unlink reported success despite failed %s", cut.Point)
					}
					if slices.Contains(beforeRetirement, cut) {
						if strings.Contains(out, `{"unlinked":true}`) {
							t.Error("unlink reported success before device removal")
						}
						container, err := openSessionContainer(filepath.Join(state, sessionDBName))
						if err != nil {
							t.Fatal(err)
						}
						device, err := container.GetFirstDevice(context.Background())
						if err := errors.Join(err, closeContainer(container)); err != nil {
							t.Fatal(err)
						}
						if device == nil || device.ID == nil || *device.ID != jid {
							t.Fatalf("unlink cut before device removal must leave %s linked", jid)
						}
						return
					}
					seventhClean(t, binary, state, "pair-only", "idle")
					out = seventhClean(t, binary, state, "capture-approved", "next")
					if strings.Contains(out, seventhObservation+"fetch ") {
						t.Error("capture fetched material from the old link")
					}
					for _, rec := range readAllHandoverRecords(t, filepath.Join(state, spoolDirName)) {
						if strings.HasPrefix(rec.ID, "seventh-history-") || rec.ID == seventhRow || rec.ChatName == "Old link title" {
							t.Errorf("capture published old link record %s (%s)", rec.ID, rec.ChatName)
						}
					}
				})
			}
		})
	}
}

type seventhDrainCase struct {
	Name      string `json:"name"`
	Kind      string `json:"kind"`
	Mode      string `json:"mode"`
	Cut       string `json:"cut"`
	Swallowed bool   `json:"swallowed"`
	Missed    string `json:"missed,omitempty"`
	Restart   string `json:"restart,omitempty"`
}

func TestL7SeventhConnectorFixtures(t *testing.T) {
	root := os.Getenv("L7_SEVENTH_CONNECTOR_ROOT")
	if root == "" {
		t.Skip("connector sync subprocess only")
	}
	binary := l7BuildFaultBinary(t)
	raw, err := os.ReadFile(binary)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "bridge"), raw, 0o700); err != nil {
		t.Fatal(err)
	}

	var cases []*seventhDrainCase
	add := func(name, kind, mode, cut string, swallowed bool) string {
		cases = append(cases, &seventhDrainCase{Name: name, Kind: kind, Mode: mode, Cut: cut, Swallowed: swallowed})
		return filepath.Join(root, name, "helper")
	}
	t.Run("operation-cuts", func(t *testing.T) {
		for _, kind := range []string{"history-remote", "history-inline", "waiting"} {
			seed := func(t *testing.T, state string) {
				seedPairedSession(t, state)
				if kind == "waiting" {
					seventhSeedWaiting(t, state, removalChat)
				} else {
					seventhSeedHistory(t, state, kind == "history-inline", 3)
				}
			}
			probe := filepath.Join(t.TempDir(), "helper")
			seed(t, probe)
			trace, err := seventhRun(t, binary, probe, "capture-approved", "hold-writer", "trace-after", "")
			if err != nil {
				t.Fatalf("trace %s: %v\n%s", kind, err, trace)
			}
			cuts := seventhCuts(trace, func(point string) bool {
				// These workloads start with durable input. Include the queue/build/ready
				// transitions and each disk, database or provider operation on retirement.
				return strings.HasPrefix(point, "publish/") ||
					kind == "waiting" && strings.HasPrefix(point, "waiting-write/") ||
					kind != "waiting" && strings.HasPrefix(point, "kept-history/")
			})
			if len(cuts) == 0 {
				t.Fatalf("no cuts on %s", kind)
			}
			for i, cut := range cuts {
				name := fmt.Sprintf("%s-%03d", kind, i)
				state := add(name, kind, "capture-approved", cut.Action+" "+cut.Point, false)
				result := cases[len(cases)-1]
				t.Run(name, func(t *testing.T) {
					t.Parallel()
					// Queue batching can legitimately vary. Retry an unhit
					// boundary on fresh state, never a fault that fired.
					var out string
					var err error
					for attempt := 0; attempt < 5; attempt++ {
						if attempt > 0 {
							fresh, err := os.MkdirTemp(root, name+"-retry-")
							if err != nil {
								t.Fatal(err)
							}
							state = filepath.Join(fresh, "helper")
							result.Name = filepath.Base(fresh)
						}
						seed(t, state)
						out, err = seventhRun(t, binary, state, "capture-approved", "hold-writer", cut.Action, cut.Point)
						if err != nil || strings.Contains(out, l7FaultPrefix+cut.Point+"\n") {
							break
						}
					}
					if !strings.Contains(out, l7FaultPrefix+cut.Point+"\n") {
						result.Missed = fmt.Sprintf("cut did not fire (%v): %s", err, out)
						return
					}
					if cut.Action == "kill-after" {
						assertKilledBySIGKILL(t, err, cut.Point)
					}
					result.Swallowed = seventhRequiresReport(cut) && !l7ReportsError(out, err)
					if restart, err := seventhRun(t, binary, state, "capture-approved", "idle", "", ""); err != nil {
						result.Restart = fmt.Sprintf("%v: %s", err, restart)
					}
				})
			}
		}
	})
	if t.Failed() {
		return
	}
	state := add("revision", "revision", "capture-approved", "older completion after new row", false)
	seedPairedSession(t, state)
	seventhSeedWaiting(t, state, removalChat)
	seventhClean(t, binary, state, "capture-approved", "revision")
	seventhClean(t, binary, state, "capture-approved", "idle")

	state = add("redelivery", "redelivery", "capture-approved", "two separate captures of the same message", false)
	seedPairedSession(t, state)
	seventhClean(t, binary, state, "capture-approved", "voice")
	seventhClean(t, binary, state, "capture-approved", "voice")

	state = add("hundred", "hundred", "unlink", "first file consumed before unlink", false)
	seedPairedSession(t, state)
	for i := 1; i <= 100; i++ {
		// Seed the agreed flat hand-over format and publication high-water value.
		rec := spoolRecord{RecordVersion: spoolRecordVersion, ID: fmt.Sprintf("seventh-%03d", i),
			ChatJID: removalChat.String(), SenderJID: removalChat.String(), Timestamp: "2026-12-08T10:00:00Z", Text: fmt.Sprintf("made-up batch %d", i)}
		data, err := json.Marshal(rec)
		if err != nil {
			t.Fatal(err)
		}
		l7Write(t, filepath.Join(state, spoolDirName, fmt.Sprintf("%020d.jsonl", i)), append(data, '\n'))
	}
	// Initialize production ownership tags without touching the seeded records.
	for _, dir := range []string{spoolDirName, filepath.Join(spoolDirName, spoolTmpDirName)} {
		l7Write(t, filepath.Join(state, dir, bridgeDirTagName), []byte(bridgeDirTagContent))
	}
	l7Write(t, spoolSeqPath(state), []byte("100\n"))
	for _, kind := range []string{"history-inline", "history-remote"} {
		state := add(kind+"-repeat", kind+"-repeat", "capture-approved", "whole chunk delivered again", false)
		seedPairedSession(t, state)
		seventhSeedHistory(t, state, kind == "history-inline", 3)
		seventhClean(t, binary, state, "capture-approved", "idle")
		seventhSeedHistory(t, state, kind == "history-inline", 3)
		seventhClean(t, binary, state, "capture-approved", "idle")
	}
	for _, kind := range []string{"history", "waiting"} {
		state := add("pressure-"+kind, "pressure-"+kind, "capture-approved", "full queue and failed publication", false)
		seedPairedSession(t, state)
		if kind == "history" {
			seventhSeedHistory(t, state, false, 3)
		} else {
			seventhSeedWaiting(t, state, removalChat)
		}
		out, err := seventhRun(t, binary, state, "capture-approved", "pressure-"+kind, "", "")
		if err == nil || !strings.Contains(out, seventhObservation+"filled live queue") ||
			!strings.Contains(out, fmt.Sprintf("%sworker reached full queue (%d/%d)", seventhObservation, spoolQueueSize, spoolQueueSize)) {
			t.Fatalf("full-queue %s did not reach a reported publish failure: %v\n%s", kind, err, out)
		}
		if err := os.Remove(spoolSeqPath(state)); err != nil {
			t.Fatal(err)
		}
		seventhClean(t, binary, state, "capture-approved", "idle")
	}
	data, err := json.Marshal(cases)
	if err != nil {
		t.Fatal(err)
	}
	l7Write(t, filepath.Join(root, "cases.json"), data)
}

func TestL7SeventhMissingSessionUnlinkStillTakesLock(t *testing.T) {
	binary := l7BuildFaultBinary(t)
	state := filepath.Join(t.TempDir(), "helper")
	seventhSeedOldLink(t, state)
	if err := os.Remove(filepath.Join(state, sessionDBName)); err != nil {
		t.Fatal(err)
	}
	unlock, err := holdBridgeSessionLock(state)
	if err != nil {
		t.Fatal(err)
	}
	defer unlock()
	out, err := seventhRun(t, binary, state, "unlink", "idle", "", "")
	if err == nil || strings.Contains(out, `{"unlinked":true}`) {
		t.Fatalf("unlink took the no-session road and reported success while another process held bridge.lock: %s", out)
	}
}

func TestL7SeventhInlineMarkerFixture(t *testing.T) {
	if os.Getenv("L7_NOTIFICATION_MARKER") == "" {
		t.Skip("connector marker subprocess only")
	}
	os.Args = []string{os.Args[0], "--pair-only"}
	if err := run(os.Args[1:], seventhDeps("incoming-inline")); err != nil {
		t.Fatal(err)
	}
}
