//go:build darwin || linux

package main

import (
	"context"
	"encoding/json"
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/proto/waHistorySync"
	"go.mau.fi/whatsmeow/store"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
	waLog "go.mau.fi/whatsmeow/util/log"
)

const eighthLiveID = "eighth-live"
const eighthText = "made-up eighth-step live text"

type eighthProvider struct {
	*seventhProvider
	state         string
	ready         *atomic.Bool
	refused       atomic.Bool
	manualReceipt bool
}

// This fake models the provider seam. The SDK's void registration treats
// return as success. Its automatic history receipt may run before dispatch.
func (c *eighthProvider) AddEventHandlerWithSuccessStatus(handler whatsmeow.EventHandlerWithSuccessStatus) uint32 {
	return c.seventhProvider.AddEventHandlerWithSuccessStatus(func(event any) bool {
		accepted := handler(event)
		if !accepted {
			fmt.Fprintln(os.Stderr, "eighth handler refused")
			c.refused.Store(true)
		}
		return accepted
	})
}

func (c *eighthProvider) SetDisableManualHistorySyncReceipt(disabled bool) {
	c.manualReceipt = disabled
}

func (c *eighthProvider) SendProtocolMessageReceipt(_ context.Context, id types.MessageID, kind types.ReceiptType) error {
	if id == "eighth-notification" && kind == types.ReceiptTypeHistorySync {
		fmt.Fprintf(os.Stderr, "eighth history receipt inbox=%t\n", len(eighthInboxFiles(c.state)) > 0)
	}
	return nil
}

func (c *eighthProvider) sendHistory() {
	notif := seventhNotification(true, "")
	if !c.manualHist || !c.manualReceipt {
		if err := c.SendProtocolMessageReceipt(context.Background(), "eighth-notification", types.ReceiptTypeHistorySync); err != nil {
			panic(err)
		}
	}
	c.emit(&events.Message{
		Info:    types.MessageInfo{ID: "eighth-notification", MessageSource: types.MessageSource{IsFromMe: true}},
		Message: &waE2E.Message{ProtocolMessage: &waE2E.ProtocolMessage{HistorySyncNotification: notif}},
	})
}

func (c *eighthProvider) DownloadHistorySync(ctx context.Context, n *waE2E.HistorySyncNotification, disk bool) (*waHistorySync.HistorySync, error) {
	data, err := c.seventhProvider.DownloadHistorySync(ctx, n, disk)
	if err == nil && c.scenario == "scope-error" {
		// Put the failing community lookup before an approved direct chat.
		// An implementation that treats unknown as denial must not retire
		// the inbox by publishing the rest of the chunk.
		group := historyConversation(seventhGroup.String(), "eighth-unknown-group")
		data.Conversations = append([]*waHistorySync.Conversation{group}, data.Conversations...)
	}
	return data, err
}

func eighthInboxFiles(state string) []string {
	var files []string
	root := filepath.Join(state, spoolDirName)
	err := filepath.WalkDir(root, func(path string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if path == root {
			return nil
		}
		rel, err := filepath.Rel(root, path)
		if err != nil {
			return err
		}
		head, _, nested := strings.Cut(rel, string(filepath.Separator))
		if entry.IsDir() && !nested && (!strings.HasPrefix(head, ".") || head == spoolTmpDirName) {
			return filepath.SkipDir
		}
		if nested && entry.Type().IsRegular() && !strings.HasPrefix(entry.Name(), ".") {
			files = append(files, path)
		}
		return nil
	})
	if err != nil && !os.IsNotExist(err) {
		panic(err)
	}
	return files
}

func eighthDeps(scenario string) bridgeDeps {
	base := "idle"
	if scenario == "scope-error" {
		base = scenario
	}
	deps := seventhDeps(base)
	newClient := deps.newClient
	state := os.Getenv(stateDirEnv)
	ready := new(atomic.Bool)
	handlerReturned := make(chan struct{})
	writerBuilding := make(chan struct{})
	var cutPublish atomic.Bool
	deps.writeHook = func(point string) {
		switch point {
		case "batch_temp_before_sync":
			switch scenario {
			case "live":
				// Give the producer a chance to answer while the file is
				// still building. A synchronous answer waits for release.
				select {
				case <-handlerReturned:
				case <-time.After(100 * time.Millisecond):
				}
			case "pressure":
				if !cutPublish.CompareAndSwap(false, true) {
					return
				}
				close(writerBuilding)
				select {
				case <-handlerReturned:
				case <-time.After(2 * time.Second):
				}
				// Refuse promotion with an actual file where the ready
				// directory must be created. The batch cannot be ready.
				leaves, err := filepath.Glob(filepath.Join(state, spoolDirName, spoolTmpDirName, "*", "building"))
				if err != nil || len(leaves) != 1 {
					panic(fmt.Sprintf("locating building batch: %v %v", leaves, err))
				}
				if err := os.WriteFile(filepath.Join(filepath.Dir(leaves[0]), "ready"), nil, 0o600); err != nil {
					panic(err)
				}
			}
		case "batch_temp_after_sync", "batch_after_record_move":
			ready.Store(true)
		}
	}
	deps.newClient = func(device *store.Device, log waLog.Logger) providerClient {
		parent := newClient(device, log).(*seventhProvider)
		c := &eighthProvider{seventhProvider: parent, state: state, ready: ready}
		connect := parent.onConnect
		parent.onConnect = func(script *scriptedProviderClient) error {
			if err := connect(script); err != nil {
				return err
			}
			switch scenario {
			case "live":
				c.emit(textEvent(removalChat, eighthLiveID, eighthText))
				fmt.Fprintf(os.Stderr, "eighth live answer yes=%t ready=%t\n", !c.refused.Load(), c.ready.Load())
				close(handlerReturned)
			case "history", "scope-error":
				c.sendHistory()
			case "pressure":
				// Pause the writer with a primer so the burst arrives
				// after it stops taking work from the queue.
				primerDone := make(chan struct{})
				go func() {
					defer close(primerDone)
					c.emit(textEvent(removalChat, "eighth-pressure-primer", eighthText))
				}()
				<-writerBuilding
				for i := 0; i <= spoolQueueSize; i++ {
					c.emit(textEvent(removalChat, fmt.Sprintf("eighth-pressure-%d", i), eighthText))
					if c.refused.Load() {
						break
					}
				}
				close(handlerReturned)
				<-primerDone
				fmt.Fprintf(os.Stderr, "eighth pressure refused=%t\n", c.refused.Load())
			}
			return nil
		}
		return c
	}
	return deps
}

func TestL7EighthAcknowledgmentsAndRecovery(t *testing.T) {
	binary := l7BuildFaultBinary(t)
	for _, tc := range []struct {
		name string
		run  func(*testing.T, string)
	}{
		{"LiveAnswerFollowsReadyBatch", eighthLiveAnswerFollowsReadyBatch},
		{"HistoryReceiptFollowsInboxWrite", eighthHistoryReceiptFollowsInboxWrite},
		{"OlderCompletionLeavesNewerWaitingRevision", eighthOlderCompletionLeavesNewerWaitingRevision},
		{"FullQueuePublishFailureRefusesLiveDelivery", eighthFullQueuePublishFailureRefusesLiveDelivery},
		{"FailedHistoryLookupLeavesInboxFile", eighthFailedHistoryLookupLeavesInboxFile},
	} {
		t.Run(tc.name, func(t *testing.T) { tc.run(t, binary) })
	}
}

func eighthLiveAnswerFollowsReadyBatch(t *testing.T, binary string) {
	state := filepath.Join(t.TempDir(), "helper")
	seedPairedSession(t, state)
	out, err := l7BridgeChild(t, binary, state, "capture-approved", "eighth-live", "", "")
	if err != nil {
		t.Fatalf("capture: %v\n%s", err, out)
	}
	if !strings.Contains(out, "eighth live answer yes=true ready=true") {
		t.Errorf("live callback answered before ready:\n%s", out)
	}
}

func eighthHistoryReceiptFollowsInboxWrite(t *testing.T, binary string) {
	for _, mode := range []string{"pair-only", "list-chats", "capture-approved"} {
		t.Run(mode, func(t *testing.T) {
			state := filepath.Join(t.TempDir(), "helper")
			seedPairedSession(t, state)
			out, err := l7BridgeChild(t, binary, state, mode, "eighth-history", "", "")
			if err != nil {
				t.Fatalf("history: %v\n%s", err, out)
			}
			if !strings.Contains(out, "eighth history receipt inbox=true") ||
				strings.Contains(out, "eighth history receipt inbox=false") {
				t.Errorf("history receipt did not follow inbox write:\n%s", out)
			}
		})
	}
}

func eighthOlderCompletionLeavesNewerWaitingRevision(t *testing.T, binary string) {
	state := filepath.Join(t.TempDir(), "helper")
	seedPairedSession(t, state)
	seventhSeedWaiting(t, state, removalChat)
	seventhClean(t, binary, state, "capture-approved", "revision")
	var publishedOld bool
	for _, record := range readAllHandoverRecords(t, filepath.Join(state, spoolDirName)) {
		if record.ID == seventhRow && record.DownloadStatus == "ok" {
			raw, err := os.ReadFile(filepath.Join(state, record.MediaPath))
			publishedOld = err == nil && string(raw) == seventhVoiceBytes
		}
	}
	if !publishedOld {
		t.Fatal("older download did not complete and publish its bytes")
	}
	db, err := openWaitingSQLite(state, false)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	var stored string
	err = db.QueryRow("SELECT entry_json FROM media_waiting WHERE chat_jid = ? AND msg_id = ?",
		removalChat.String(), seventhRow).Scan(&stored)
	if err != nil {
		t.Fatalf("read newer waiting revision: %v", err)
	}
	var row waitingMediaEntry
	if err := json.Unmarshal([]byte(stored), &row); err != nil {
		t.Fatal(err)
	}
	if row.MediaDirectPath != seventhNewVoiceURL {
		t.Errorf("older completion displaced the newer waiting revision: %q", row.MediaDirectPath)
	}
}

func eighthFullQueuePublishFailureRefusesLiveDelivery(t *testing.T, binary string) {
	state := filepath.Join(t.TempDir(), "helper")
	seedPairedSession(t, state)
	out, err := l7BridgeChild(t, binary, state, "capture-approved", "eighth-pressure", "", "")
	if err == nil || !strings.Contains(out, "eighth pressure refused=true") {
		t.Errorf("failed pre-ready write must refuse delivery and stop capture: %v\n%s", err, out)
	}
}

func eighthFailedHistoryLookupLeavesInboxFile(t *testing.T, binary string) {
	state := filepath.Join(t.TempDir(), "helper")
	seedPairedSession(t, state)
	out, _ := l7BridgeChild(t, binary, state, "capture-approved", "eighth-scope-error", "", "")
	if !strings.Contains(out, seventhObservation+"lookup "+seventhGroup.String()+" connected=true") {
		t.Fatalf("did not exercise a connected history lookup:\n%s", out)
	}
	if files := eighthInboxFiles(state); len(files) != 1 {
		t.Errorf("failed scope lookup retired the inbox file: %v", files)
	}
}

func TestL7EighthOnlyDrainRetiresHistoryInboxEntries(t *testing.T) {
	// Link teardown is the only separate road allowed to clear the inbox.
	allowed := map[string][]string{
		"inbox entry":      {"drainKeptHistoryLoop", "clearKeptHistory"},
		"clearKeptHistory": {"clearLinkState", "clearHelperState"},
	}
	files, err := filepath.Glob("*.go")
	if err != nil {
		t.Fatal(err)
	}
	fset := token.NewFileSet()
	for _, name := range files {
		if strings.HasSuffix(name, "_test.go") {
			continue
		}
		file, err := parser.ParseFile(fset, name, nil, 0)
		if err != nil {
			t.Fatal(err)
		}
		for _, decl := range file.Decls {
			fn, ok := decl.(*ast.FuncDecl)
			if !ok || fn.Body == nil {
				continue
			}
			ast.Inspect(fn.Body, func(n ast.Node) bool {
				call, ok := n.(*ast.CallExpr)
				if !ok {
					return true
				}
				callee, ok := call.Fun.(*ast.Ident)
				if !ok {
					return true
				}
				operation := callee.Name
				if (operation == "removeBridgeOwned" || operation == "removeBridgeOwnedAt") && len(call.Args) >= 3 {
					kind, _ := call.Args[1].(*ast.Ident)
					parent, _ := call.Args[2].(*ast.Ident)
					if kind != nil && (kind.Name == "removeInboxFile" ||
						kind.Name == "removeFileInLeaf" && parent != nil && parent.Name == "historyPendingRel") {
						operation = "inbox entry"
					}
				}
				if callers, tracked := allowed[operation]; tracked && !slices.Contains(callers, fn.Name.Name) {
					t.Errorf("%s: %s retires history through %s outside the drain or link teardown",
						fset.Position(call.Pos()), fn.Name.Name, callee.Name)
				}
				return true
			})
		}
	}
}

// Capture only occurs in capture mode. Pairing and listing also receive
// notifications. All lock-taking modes must settle a ready live batch.
func TestL7EighthCrashBoundaries(t *testing.T) {
	binary := l7BuildFaultBinary(t)
	for _, tc := range []struct {
		name, scenario, mode, suffix string
		restartModes                 []string
	}{
		{"live-ready", "live", "capture-approved", "/Rename/ready", []string{"capture-approved", "pair-only", "list-chats", "unlink"}},
		{"history-ready", "history", "capture-approved", "/Rename/ready", []string{"capture-approved"}},
		{"history-inbox-pair", "history", "pair-only", "/Rename/history-notification", []string{"capture-approved"}},
		{"history-inbox-list", "history", "list-chats", "/Rename/history-notification", []string{"capture-approved"}},
		{"history-inbox-capture", "history", "capture-approved", "/Rename/history-notification", []string{"capture-approved"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			probe := filepath.Join(t.TempDir(), "helper")
			seedPairedSession(t, probe)
			trace, err := l7BridgeChild(t, binary, probe, tc.mode, "eighth-"+tc.scenario, "trace-after", "")
			if err != nil {
				t.Fatalf("discover %s boundary: %v\n%s", tc.suffix, err, trace)
			}
			var point string
			for _, line := range strings.Split(trace, "\n") {
				if path, ok := strings.CutPrefix(line, seventhSuccessPrefix); ok && strings.HasSuffix(path, tc.suffix) {
					point = path
					break
				}
			}
			if point == "" {
				t.Fatalf("did not observe %s:\n%s", tc.suffix, trace)
			}
			for _, restart := range tc.restartModes {
				for _, action := range []string{"kill", "kill-after"} {
					// Before ready, retry uses the same capture link.
					if tc.scenario == "live" && action == "kill" && restart != "capture-approved" {
						continue
					}
					t.Run(restart+"/"+action, func(t *testing.T) {
						state := filepath.Join(t.TempDir(), "helper")
						fixtureRoot := os.Getenv("L7_EIGHTH_CONNECTOR_ROOT")
						if fixtureRoot != "" {
							state = filepath.Join(fixtureRoot, t.Name())
						}
						seedPairedSession(t, state)
						out, err := l7BridgeChild(t, binary, state, tc.mode, "eighth-"+tc.scenario, action, point)
						if !strings.Contains(out, l7FaultPrefix+point+"\n") {
							t.Fatalf("did not reach boundary %s: %v\n%s", point, err, out)
						}
						assertKilledBySIGKILL(t, err, point)
						if tc.name == "history-ready" && len(eighthInboxFiles(state)) != 1 {
							t.Errorf("history inbox was retired at the ready boundary, before the drain resumed")
						}

						// No provider resend after a receipt. Test resend
						// only before acceptance, and never rely on it
						// after the durable boundary has been crossed.
						scenario := "seventh-idle"
						ack := strings.Contains(out, "eighth live answer yes=true") ||
							strings.Contains(out, "eighth history receipt ")
						beforeAcceptance := action == "kill" &&
							(tc.scenario == "live" || strings.HasPrefix(tc.name, "history-inbox"))
						if fixtureRoot == "" && beforeAcceptance && ack {
							t.Errorf("provider was acknowledged before %s", tc.suffix)
						}
						if beforeAcceptance && !ack {
							scenario = "eighth-" + tc.scenario
						}
						out, err = l7BridgeChild(t, binary, state, restart, scenario, "", "")
						if err != nil {
							t.Fatalf("restart via %s: %v\n%s", restart, err, out)
						}
						if fixtureRoot != "" {
							return // The connector asserts emitted bytes against these files.
						}

						want := map[string]string{eighthLiveID: eighthText}
						if tc.scenario == "history" {
							want = map[string]string{}
							for i := 1; i <= 3; i++ {
								id := fmt.Sprintf("seventh-history-%d", i)
								want[id] = "hello " + id
							}
						}
						for _, record := range readAllHandoverRecords(t, filepath.Join(state, spoolDirName)) {
							if want[record.ID] == record.Text {
								delete(want, record.ID)
							}
						}
						if len(want) > 0 {
							t.Errorf("restart lost messages after the cut: %v", want)
						}
					})
				}
			}
		})
	}
}
