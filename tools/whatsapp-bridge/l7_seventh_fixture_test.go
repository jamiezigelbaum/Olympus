//go:build darwin || linux

package main

import (
	"bytes"
	"compress/zlib"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/proto/waHistorySync"
	"go.mau.fi/whatsmeow/store"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
	waLog "go.mau.fi/whatsmeow/util/log"
	"google.golang.org/protobuf/proto"
)

const seventhSuccessPrefix = "L7_SUCCEEDED "
const seventhObservation = "L7_OBSERVED "
const seventhHistoryURL = "/made-up/seventh-history"
const seventhVoiceURL = "/made-up/seventh-voice"
const seventhNewVoiceURL = "/made-up/newer-voice"
const seventhVoiceBytes = "made-up seventh-step voice"
const seventhRevisionBytes = "made-up replacement voice"
const seventhRow = "seventh-waiting"

var seventhGroup = types.NewJID("120363000000000022", types.GroupServer)
var seventhObserveCalls bool
var seventhPause, seventhPressureOnce sync.Once
var seventhWriterBuilding = make(chan struct{})
var seventhBackpressured = make(chan struct{})
var seventhBurstAtWriter = make(chan struct{})
var seventhPendingWrites atomic.Int32

func seventhKill() {
	if err := syscall.Kill(os.Getpid(), syscall.SIGKILL); err != nil {
		panic(err)
	}
	select {}
}

func seventhIsWorkerCaller() bool {
	var pcs [24]uintptr
	frames := runtime.CallersFrames(pcs[:runtime.Callers(2, pcs[:])])
	for {
		frame, more := frames.Next()
		if strings.Contains(frame.Function, ".drainKeptHistory") || strings.Contains(frame.Function, ".drainWaiting") {
			return true
		}
		if !more {
			return false
		}
	}
}

// The synchronous writer has a mutex rather than an ingress channel. Count
// live calls blocked at the writer while the primer holds that mutex.
func seventhEnterWriter(site string) func() {
	if !seventhObserveCalls {
		return func() {}
	}
	pressure := strings.HasPrefix(os.Getenv(l7FixtureEnv), "seventh-pressure-")
	if !seventhIsWorkerCaller() {
		if !pressure {
			return func() {}
		}
		if seventhPendingWrites.Add(1) == spoolQueueSize {
			close(seventhBurstAtWriter)
		}
		return func() { seventhPendingWrites.Add(-1) }
	}
	if pressure {
		<-seventhBurstAtWriter
		pending := seventhPendingWrites.Load()
		seventhPressureOnce.Do(func() {
			fmt.Fprintf(os.Stderr, "%sworker reached full queue (%d/%d)\n", seventhObservation, pending, spoolQueueSize)
			close(seventhBackpressured)
		})
	}
	return func() { seventhQueueBoundary(site) }
}

func seventhQueueBoundary(site string) {
	if l7Action != "trace-after" && l7Action != "kill-after" {
		return
	}
	point := l7Road(site) + "/" + site
	if l7Action == "trace-after" {
		fmt.Fprintf(os.Stderr, "%sfalse %s\n", l7TracePrefix, point)
		fmt.Fprintln(os.Stderr, seventhSuccessPrefix+point)
	}
	if l7Action == "kill-after" && point == l7Target && l7Injected.CompareAndSwap(false, true) {
		fmt.Fprintln(os.Stderr, l7FaultPrefix+point)
		seventhKill()
	}
}

func seventhNameBoundary(point string, args []reflect.Value) string {
	if !seventhObserveCalls || len(args) == 0 || args[0].Kind() != reflect.String {
		return point
	}
	name := args[0].String()
	switch {
	case strings.HasSuffix(point, "/Mkdir") && isHex32(name):
		return point + "/generated"
	case strings.HasSuffix(point, "/Mkdir") && len(name) == 20 && strings.Trim(name, "0123456789") == "":
		return point + "/batch"
	case strings.HasSuffix(point, "/Mkdir"):
		return point + "/" + name
	case strings.HasSuffix(point, "/OpenFile") && name == bridgeDirTagName:
		return point + "/create-tag"
	case strings.HasSuffix(point, "/ReadFile") && strings.HasSuffix(name, ".pb"):
		return point + "/notification"
	case strings.HasSuffix(point, "/Exec") && strings.HasPrefix(name, "DELETE FROM media_waiting WHERE seq ="):
		return point + "/retire-row"
	case strings.HasSuffix(point, "/Rename") && len(args) == 2 && strings.HasPrefix(args[1].String(), "ready/"):
		return point + "/ready"
	}
	return point
}

func seventhHistory(marker string, count int) *waHistorySync.HistorySync {
	ids := make([]string, count)
	for i := range ids {
		ids[i] = fmt.Sprintf("seventh-history-%d", i+1)
	}
	conv := historyConversation(removalChat.String(), ids...)
	if marker != "" {
		conv.Messages[0].Message.Message.Conversation = proto.String(marker)
	}
	return &waHistorySync.HistorySync{SyncType: waHistorySync.HistorySync_FULL.Enum(), Conversations: []*waHistorySync.Conversation{conv}}
}

func seventhNotification(inline bool, marker string) *waE2E.HistorySyncNotification {
	if !inline {
		return &waE2E.HistorySyncNotification{DirectPath: proto.String(seventhHistoryURL)}
	}
	raw, err := proto.Marshal(seventhHistory(marker, 3))
	if err != nil {
		panic(err)
	}
	var compressed bytes.Buffer
	zw := zlib.NewWriter(&compressed)
	if _, err := zw.Write(raw); err != nil {
		panic(err)
	}
	if err := zw.Close(); err != nil {
		panic(err)
	}
	return &waE2E.HistorySyncNotification{InitialHistBootstrapInlinePayload: compressed.Bytes()}
}

type seventhProvider struct {
	*scriptedProviderClient
	blob, scenario string
	free           *atomic.Uint64
	replace        sync.Once
}

func (c *seventhProvider) DownloadHistorySync(_ context.Context, n *waE2E.HistorySyncNotification, _ bool) (*waHistorySync.HistorySync, error) {
	fmt.Fprintln(os.Stderr, seventhObservation+"fetch history")
	raw := n.GetInitialHistBootstrapInlinePayload()
	var err error
	if len(raw) != 0 {
		var reader io.ReadCloser
		reader, err = zlib.NewReader(bytes.NewReader(raw))
		if err == nil {
			raw, err = io.ReadAll(reader)
			err = errors.Join(err, reader.Close())
		}
	} else {
		raw, err = os.ReadFile(c.blob)
	}
	if err != nil {
		return nil, err
	}
	var data waHistorySync.HistorySync
	err = proto.Unmarshal(raw, &data)
	return &data, err
}

func (c *seventhProvider) DeleteMedia(_ context.Context, _ whatsmeow.MediaType, path string, _ []byte, _ string) error {
	if path != seventhHistoryURL {
		return fmt.Errorf("unknown synthetic blob %q", path)
	}
	return os.Remove(c.blob)
}

func (c *seventhProvider) Logout(ctx context.Context) error { return c.device.Delete(ctx) }

func (c *seventhProvider) GetGroupInfo(_ context.Context, jid types.JID) (*types.GroupInfo, error) {
	fmt.Fprintf(os.Stderr, "%slookup %s connected=%t\n", seventhObservation, jid, c.IsConnected())
	if !c.IsConnected() || c.scenario == "scope-error" {
		return nil, errors.New("made-up group membership unavailable")
	}
	return &types.GroupInfo{JID: jid}, nil
}

func (c *seventhProvider) DownloadMediaWithPathToFile(ctx context.Context, path string, key, enc, sha []byte, mt whatsmeow.MediaType, mms string, retry bool, file whatsmeow.File) error {
	fmt.Fprintln(os.Stderr, seventhObservation+"fetch "+path)
	if path == seventhVoiceURL && c.scenario == "revision" {
		c.replace.Do(func() {
			// While the old fetch is in progress, route a redelivery
			// through capture's real waiting writer under a low disk floor.
			c.free.Store(1)
			c.emit(doorAudioEvent(removalChat, seventhRow, seventhNewVoiceURL, len(seventhRevisionBytes)))
			c.free.Store(testVolume)
		})
	}
	if path == seventhNewVoiceURL && c.scenario == "revision" {
		return errors.New("new revision is not fetchable until restart")
	}
	return c.scriptedProviderClient.DownloadMediaWithPathToFile(ctx, path, key, enc, sha, mt, mms, retry, file)
}

func seventhDeps(scenario string) bridgeDeps {
	state, mode := os.Getenv(stateDirEnv), os.Args[1]
	deps := defaultBridgeDeps()
	deps.checkWAVersion = nil
	free := new(atomic.Uint64)
	free.Store(testVolume)
	deps.space = func(string) (uint64, uint64, error) { return free.Load(), testVolume, nil }
	stop := make(chan struct{})
	if mode == "--capture-approved" {
		deps.stop = stop
	}
	deps.newClient = func(device *store.Device, _ waLog.Logger) providerClient {
		client := &seventhProvider{
			scriptedProviderClient: newScriptedClient(device),
			blob:                   filepath.Join(filepath.Dir(state), "provider.pb"),
			scenario:               scenario, free: free,
		}
		client.mediaBytes[seventhVoiceURL] = []byte(seventhVoiceBytes)
		client.mediaBytes[seventhNewVoiceURL] = []byte(seventhRevisionBytes)
		client.onConnect = func(c *scriptedProviderClient) error {
			if scenario == "offline" {
				return errors.New("made-up offline provider")
			}
			if mode == "--pair-only" && device.ID == nil {
				jid := types.NewJID("15550008888", types.DefaultUserServer)
				jid.Device = 1
				device.ID, device.Account = &jid, fakeAccountIdentity()
				if err := device.Save(context.Background()); err != nil {
					return err
				}
				c.mu.Lock()
				c.loggedIn = true
				c.mu.Unlock()
				c.emit(&events.PairSuccess{})
			}
			switch scenario {
			case "incoming-inline", "incoming-remote":
				notif := seventhNotification(scenario == "incoming-inline", os.Getenv("L7_NOTIFICATION_MARKER"))
				c.emit(&events.Message{Info: types.MessageInfo{ID: "seventh-notification", MessageSource: types.MessageSource{IsFromMe: true}}, Message: &waE2E.Message{
					ProtocolMessage: &waE2E.ProtocolMessage{HistorySyncNotification: notif},
				}})
				c.mu.Lock()
				manual := c.manualHist
				c.mu.Unlock()
				// Model the SDK's automatic callback and destructive provider acknowledgment.
				if !manual {
					fmt.Fprintln(os.Stderr, seventhObservation+"automatic history download")
					decoded, err := client.DownloadHistorySync(context.Background(), notif, false)
					if err != nil {
						return err
					}
					c.emit(&events.HistorySync{Data: decoded})
					if notif.GetDirectPath() != "" {
						if err := client.DeleteMedia(context.Background(), whatsmeow.MediaHistory, notif.GetDirectPath(), nil, ""); err != nil {
							return err
						}
					}
				}
			case "voice":
				c.emit(doorAudioEvent(removalChat, "seventh-redelivery", seventhVoiceURL, len(seventhVoiceBytes)))
			case "pressure-history", "pressure-waiting":
				var ingress sync.WaitGroup
				ingress.Go(func() {
					c.emit(textEvent(removalChat, "seventh-pressure-primer", "made-up primer"))
				})
				<-seventhWriterBuilding
				for i := range spoolQueueSize {
					ingress.Go(func() {
						c.emit(textEvent(removalChat, fmt.Sprintf("seventh-pressure-%d", i), "made-up pressure"))
					})
				}
				<-seventhBurstAtWriter
				fmt.Fprintf(os.Stderr, "%sfilled live queue (%d/%d)\n", seventhObservation,
					seventhPendingWrites.Load(), spoolQueueSize)
				go func() {
					ingress.Wait()
					close(stop)
				}()
				return nil
			case "live-name":
				c.emit(&events.GroupInfo{JID: sixthNameChat, Name: &types.GroupName{Name: sixthNewName}})
			case "next":
				c.emit(textEvent(removalChat, "seventh-next", "made-up next link message"))
			}
			if mode == "--capture-approved" {
				close(stop)
			}
			return nil
		}
		return client
	}
	if strings.HasPrefix(scenario, "pressure-") {
		deps.writeHook = func(point string) {
			if point == "batch_temp_before_sync" {
				seventhPause.Do(func() {
					close(seventhWriterBuilding)
					<-seventhBackpressured
				})
			}
			if point == "spool_seq" {
				// The production rename must fail on an actual directory at
				// its destination. The parent test removes this obstruction.
				if err := os.Mkdir(spoolSeqPath(state), 0o700); err != nil {
					panic(err)
				}
			}
		}
	}
	if scenario == "hold-writer" && (strings.HasSuffix(l7Target, "/DeleteMedia") ||
		strings.HasSuffix(l7Target, "/Remove/entry") || strings.HasSuffix(l7Target, "/retire-row")) {
		deps.writeHook = func(point string) {
			if point == "batch_temp_before_sync" {
				seventhPause.Do(func() {
					// Hold building open while the worker gets a chance to retire its source.
					<-time.After(150 * time.Millisecond)
				})
			}
		}
	}
	return deps
}

func seventhWaitingJSON(chat types.JID, path, payload string) string {
	body, err := json.Marshal(waitingMediaEntry{
		ID: seventhRow, ChatJID: chat.String(), SenderJID: chat.String(),
		Timestamp: "2026-12-08T10:00:00Z", MediaType: "audio", MediaMime: "audio/ogg",
		MediaSizeBytes: int64(len(payload)), MediaDirectPath: path,
	})
	if err != nil {
		panic(err)
	}
	return string(body)
}

func seventhSeedWaiting(t *testing.T, state string, chat types.JID) {
	t.Helper()
	db, err := openWaitingSQLite(state, true)
	if err != nil {
		t.Fatal(err)
	}
	_, err = db.Exec("INSERT INTO media_waiting (chat_jid, msg_id, entry_json) VALUES (?, ?, ?)",
		chat.String(), seventhRow, seventhWaitingJSON(chat, seventhVoiceURL, seventhVoiceBytes))
	if err = errors.Join(err, db.Close()); err != nil {
		t.Fatal(err)
	}
}

func seventhSeedHistory(t *testing.T, state string, inline bool, count int) {
	t.Helper()
	if !inline {
		seventhSeedProviderBlob(t, state, count)
	}
	if err := keepHistorySyncNotification(state, "seventh-notification", seventhNotification(inline, "")); err != nil {
		t.Fatal(err)
	}
}

func seventhSeedProviderBlob(t *testing.T, state string, count int) {
	t.Helper()
	raw, err := proto.Marshal(seventhHistory("", count))
	if err != nil {
		t.Fatal(err)
	}
	l7Write(t, filepath.Join(filepath.Dir(state), "provider.pb"), raw)
}

func seventhRun(t *testing.T, binary, state, mode, scenario, action, point string) (string, error) {
	t.Helper()
	return l7BridgeChild(t, binary, state, mode, "seventh-"+scenario, action, point)
}

func seventhClean(t *testing.T, binary, state, mode, scenario string) string {
	t.Helper()
	out, err := seventhRun(t, binary, state, mode, scenario, "", "")
	if err != nil {
		t.Fatalf("%s/%s: %v\n%s", mode, scenario, err, out)
	}
	return out
}
