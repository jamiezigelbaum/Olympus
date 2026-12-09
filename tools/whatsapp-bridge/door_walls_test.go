//go:build darwin || linux

package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/proto/waAdv"
	"go.mau.fi/whatsmeow/proto/waCommon"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/proto/waHistorySync"
	"go.mau.fi/whatsmeow/proto/waWeb"
	"go.mau.fi/whatsmeow/store"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
	waLog "go.mau.fi/whatsmeow/util/log"
	"google.golang.org/protobuf/proto"
)

// scriptedProviderClient implements providerClient so tests drive run() — the
// exact function main() calls with nothing between — without touching the
// network or WhatsApp's servers.
type scriptedProviderClient struct {
	mu                   sync.Mutex
	device               *store.Device
	handlers             map[uint32]whatsmeow.EventHandlerWithSuccessStatus
	nextID               uint32
	connected            bool
	loggedIn             bool
	manualHist           bool
	disableManualReceipt bool
	onConnect            func(c *scriptedProviderClient) error
	mediaBytes           map[string][]byte
	defaultData          []byte
	downloads            []string
	historyByDP          map[string]*waHistorySync.HistorySync
	groups               map[types.JID]*types.GroupInfo
	joined               []*types.GroupInfo
	logoutCalls          int32
}

func newScriptedClient(device *store.Device) *scriptedProviderClient {
	return &scriptedProviderClient{
		device:      device,
		handlers:    map[uint32]whatsmeow.EventHandlerWithSuccessStatus{},
		mediaBytes:  map[string][]byte{},
		historyByDP: map[string]*waHistorySync.HistorySync{},
		groups:      map[types.JID]*types.GroupInfo{},
	}
}

// whatsmeow client.go:1010 dispatches in registration order and stops at refusal.
func (c *scriptedProviderClient) emit(evt any) {
	c.mu.Lock()
	ids := make([]uint32, 0, len(c.handlers))
	for id := range c.handlers {
		ids = append(ids, id)
	}
	slices.Sort(ids)
	handlers := make([]whatsmeow.EventHandlerWithSuccessStatus, 0, len(ids))
	for _, id := range ids {
		handlers = append(handlers, c.handlers[id])
	}
	c.mu.Unlock()
	for _, handler := range handlers {
		if !handler(evt) {
			return
		}
	}
}

func (c *scriptedProviderClient) AddEventHandler(handler whatsmeow.EventHandler) uint32 {
	return c.AddEventHandlerWithSuccessStatus(func(evt any) bool {
		handler(evt)
		return true
	})
}

func (c *scriptedProviderClient) AddEventHandlerWithSuccessStatus(handler whatsmeow.EventHandlerWithSuccessStatus) uint32 {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.nextID++
	c.handlers[c.nextID] = handler
	return c.nextID
}

func (c *scriptedProviderClient) RemoveEventHandler(id uint32) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	_, ok := c.handlers[id]
	delete(c.handlers, id)
	return ok
}

func (c *scriptedProviderClient) Connect() error {
	return c.ConnectContext(context.Background())
}

func (c *scriptedProviderClient) ConnectContext(_ context.Context) error {
	c.mu.Lock()
	c.connected = true
	if c.device != nil && c.device.ID != nil {
		c.loggedIn = true
	}
	hook := c.onConnect
	c.mu.Unlock()
	if hook != nil {
		return hook(c)
	}
	return nil
}

func (c *scriptedProviderClient) Disconnect() {
	c.mu.Lock()
	c.connected = false
	c.mu.Unlock()
}

func (c *scriptedProviderClient) IsConnected() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.connected
}

func (c *scriptedProviderClient) IsLoggedIn() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.loggedIn
}

func (c *scriptedProviderClient) Logout(_ context.Context) error {
	atomic.AddInt32(&c.logoutCalls, 1)
	return nil
}

func (c *scriptedProviderClient) DeviceID() *types.JID {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.device == nil {
		return nil
	}
	return c.device.ID
}

func (c *scriptedProviderClient) OwnPN() types.JID {
	if c.device == nil {
		return types.JID{}
	}
	return c.device.GetJID()
}

func (c *scriptedProviderClient) OwnLID() types.JID {
	if c.device == nil {
		return types.JID{}
	}
	return c.device.GetLID()
}

func (c *scriptedProviderClient) Contacts() contactLookup {
	if c.device == nil {
		return nil
	}
	return c.device.Contacts
}

func (c *scriptedProviderClient) AllContacts(ctx context.Context) (map[types.JID]types.ContactInfo, error) {
	if c.device == nil || c.device.Contacts == nil {
		return map[types.JID]types.ContactInfo{}, nil
	}
	return c.device.Contacts.GetAllContacts(ctx)
}

func (c *scriptedProviderClient) LIDs() lidLookup {
	if c.device == nil {
		return nil
	}
	return c.device.LIDs
}

func (c *scriptedProviderClient) GetGroupInfo(_ context.Context, jid types.JID) (*types.GroupInfo, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if g, ok := c.groups[jid]; ok {
		return g, nil
	}
	return nil, errors.New("group not found")
}

func (c *scriptedProviderClient) GetJoinedGroups(_ context.Context) ([]*types.GroupInfo, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return append([]*types.GroupInfo(nil), c.joined...), nil
}

func (c *scriptedProviderClient) ParseWebMessage(chat types.JID, web *waWeb.WebMessageInfo) (*events.Message, error) {
	if web == nil {
		return nil, errors.New("nil web message")
	}
	evt := &events.Message{Message: web.GetMessage()}
	evt.Info.Chat = chat
	evt.Info.Sender = chat
	evt.Info.ID = types.MessageID(web.GetKey().GetID())
	evt.Info.IsFromMe = web.GetKey().GetFromMe()
	if ts := web.GetMessageTimestamp(); ts > 0 {
		evt.Info.Timestamp = time.Unix(int64(ts), 0).UTC()
	} else {
		evt.Info.Timestamp = time.Date(2026, 12, 8, 10, 0, 0, 0, time.UTC)
	}
	return evt, nil
}

func (c *scriptedProviderClient) DownloadHistorySync(_ context.Context, notif *waE2E.HistorySyncNotification, _ bool) (*waHistorySync.HistorySync, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if data, ok := c.historyByDP[notif.GetDirectPath()]; ok {
		return data, nil
	}
	return nil, errors.New("history blob missing")
}

func (c *scriptedProviderClient) DeleteMedia(_ context.Context, _ whatsmeow.MediaType, _ string, _ []byte, _ string) error {
	return nil
}

func (c *scriptedProviderClient) SetManualHistorySyncDownload(manual bool) {
	c.mu.Lock()
	c.manualHist = manual
	c.mu.Unlock()
}

func (c *scriptedProviderClient) SetDisableManualHistorySyncReceipt(disabled bool) {
	c.mu.Lock()
	c.disableManualReceipt = disabled
	c.mu.Unlock()
}

func (c *scriptedProviderClient) SendProtocolMessageReceipt(_ context.Context, _ types.MessageID, _ types.ReceiptType) error {
	return nil
}

func (c *scriptedProviderClient) DownloadMediaWithPathToFile(_ context.Context, directPath string, _, _, _ []byte, _ whatsmeow.MediaType, _ string, _ bool, file whatsmeow.File) error {
	c.mu.Lock()
	c.downloads = append(c.downloads, directPath)
	payload, ok := c.mediaBytes[directPath]
	if !ok {
		payload = c.defaultData
	}
	c.mu.Unlock()
	_, err := file.Write(payload)
	return err
}

func (c *scriptedProviderClient) downloadCount() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return len(c.downloads)
}

func fakeAccountIdentity() *waAdv.ADVSignedDeviceIdentity {
	return &waAdv.ADVSignedDeviceIdentity{
		Details:             []byte{1},
		AccountSignature:    make([]byte, 64),
		AccountSignatureKey: make([]byte, 32),
		DeviceSignature:     make([]byte, 64),
	}
}

func seedPairedSession(t *testing.T, stateDir string) types.JID {
	t.Helper()
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		t.Fatal(err)
	}
	container, err := openSessionContainer(filepath.Join(stateDir, sessionDBName))
	if err != nil {
		t.Fatal(err)
	}
	defer container.Close()
	dev := container.NewDevice()
	jid := types.NewJID("15550009999", types.DefaultUserServer)
	jid.Device = 1
	dev.ID = &jid
	dev.Account = fakeAccountIdentity()
	if err := dev.Save(context.Background()); err != nil {
		t.Fatal(err)
	}
	return jid
}

func doorAudioMessage(directPath string, size int) *waE2E.Message {
	return &waE2E.Message{AudioMessage: &waE2E.AudioMessage{
		Mimetype:          proto.String("audio/ogg"),
		FileLength:        proto.Uint64(uint64(size)),
		MediaKey:          []byte("door-secret-media-key-32-bytes!!"),
		DirectPath:        proto.String(directPath),
		FileSHA256:        []byte("door-plaintext-sha256-hash-bytes"),
		FileEncSHA256:     []byte("door-ciphertext-sha256-hash-byte"),
		MediaKeyTimestamp: proto.Int64(1700000000),
		Seconds:           proto.Uint32(4),
	}}
}

func doorAudioEvent(chat types.JID, id, directPath string, size int) *events.Message {
	return &events.Message{
		Info: types.MessageInfo{
			MessageSource: types.MessageSource{Chat: chat, Sender: chat},
			ID:            types.MessageID(id),
			PushName:      "Sender",
			Timestamp:     time.Date(2026, 12, 8, 10, 0, 0, 0, time.UTC),
		},
		Message: doorAudioMessage(directPath, size),
	}
}

func readAllHandoverRecords(t *testing.T, spoolDir string) []spoolRecord {
	t.Helper()
	var out []spoolRecord
	for _, name := range handoverRecordNames(t, spoolDir) {
		if !strings.HasSuffix(name, ".jsonl") {
			continue
		}
		raw := handoverFileBytes(t, filepath.Join(spoolDir, name))
		for _, line := range bytes.Split(bytes.TrimSpace(raw), []byte("\n")) {
			if len(line) == 0 {
				continue
			}
			var rec spoolRecord
			if err := json.Unmarshal(line, &rec); err != nil {
				t.Fatalf("bad record in %s: %v", name, err)
			}
			out = append(out, rec)
		}
	}
	return out
}

func runDoorCapture(
	t *testing.T,
	stateDir string,
	scope string,
	now func() time.Time,
	freeSpace uint64,
	setup func(c *scriptedProviderClient, stop chan struct{}),
) *scriptedProviderClient {
	t.Helper()
	t.Setenv(stateDirEnv, stateDir)
	t.Setenv(allowedChatsEnv, scope)
	stop := make(chan struct{})
	var built *scriptedProviderClient
	free := freeSpace
	deps := defaultBridgeDeps()
	deps.now = now
	deps.space = spaceOf(&free, testVolume)
	deps.stop = stop
	deps.checkWAVersion = nil
	deps.newClient = func(device *store.Device, _ waLog.Logger) providerClient {
		c := newScriptedClient(device)
		built = c
		setup(c, stop)
		return c
	}
	if err := run([]string{"--capture-approved"}, deps); err != nil {
		t.Fatalf("run(--capture-approved): %v", err)
	}
	return built
}

// --- Wall 5 & Wall 2: Restart order with clock set back, through run() -------

func TestDoorRestartOrderWithClockSetBack(t *testing.T) {
	stateDir := filepath.Join(t.TempDir(), "helper")
	seedPairedSession(t, stateDir)
	chat := types.NewJID("15551230001", types.DefaultUserServer)
	spoolDir := filepath.Join(stateDir, spoolDirName)

	later := time.Date(2026, 12, 10, 12, 0, 0, 0, time.UTC)
	runDoorCapture(t, stateDir, chat.String(), func() time.Time { return later }, testVolume, func(c *scriptedProviderClient, stop chan struct{}) {
		c.onConnect = func(c *scriptedProviderClient) error {
			c.emit(&events.Connected{})
			c.emit(textEvent(chat, "before-restart", "msg-1"))
			close(stop)
			return nil
		}
	})
	first := handoverRecordNames(t, spoolDir)
	if len(first) != 1 {
		t.Fatalf("first run published %v, want 1 batch", first)
	}
	if err := os.Remove(filepath.Join(spoolDir, first[0])); err != nil {
		t.Fatal(err)
	}

	// Rewind clock by 48 hours and restart with an empty hand-over.
	earlier := later.Add(-48 * time.Hour)
	runDoorCapture(t, stateDir, chat.String(), func() time.Time { return earlier }, testVolume, func(c *scriptedProviderClient, stop chan struct{}) {
		c.onConnect = func(c *scriptedProviderClient) error {
			c.emit(&events.Connected{})
			c.emit(textEvent(chat, "after-restart", "msg-2"))
			close(stop)
			return nil
		}
	})
	second := handoverRecordNames(t, spoolDir)
	if len(second) != 1 || second[0] <= first[0] {
		t.Fatalf("after clock rewind: %v must sort after %v", second, first)
	}

	runDoorCapture(t, stateDir, chat.String(), func() time.Time { return earlier }, testVolume, func(c *scriptedProviderClient, stop chan struct{}) {
		c.onConnect = func(c *scriptedProviderClient) error {
			c.emit(&events.Connected{})
			c.emit(textEvent(chat, "same-clock", "msg-3"))
			close(stop)
			return nil
		}
	})
	listed := handoverRecordNames(t, spoolDir)
	if len(listed) != 2 || listed[0] != second[0] || listed[1] <= second[0] {
		t.Fatalf("third run batch order = %v after %v", listed, second)
	}
	recs := readAllHandoverRecords(t, spoolDir)
	ids := []string{recs[0].ID, recs[1].ID}
	if !slices.Equal(ids, []string{"after-restart", "same-clock"}) {
		t.Fatalf("record order = %v", ids)
	}
	if recs[0].SavedAt == "" || recs[1].SavedAt == "" {
		t.Fatalf("saved_at missing on published records: %+v", recs)
	}
}

// --- Wall 2 & Wall 5: Temporary files do not outlive a start (SIGKILL + recovery) ---

func TestDoorKillSubprocessFixture(t *testing.T) {
	killPoint := os.Getenv("L7_DOOR_KILL_POINT")
	if killPoint == "" {
		t.Skip("door kill subprocess only")
	}
	stateDir := os.Getenv(stateDirEnv)
	mode := os.Getenv("L7_DOOR_MODE")
	if mode == "seed" {
		seedPairedSession(t, stateDir)
		return
	}
	chatA := types.NewJID("15551230001", types.DefaultUserServer)
	groupChat := types.NewJID("120363000000000001", types.GroupServer)
	stop := make(chan struct{})
	free := uint64(testVolume)
	if os.Getenv("L7_DOOR_LOW_DISK") == "1" {
		free = 1024
	}
	deps := defaultBridgeDeps()
	deps.space = spaceOf(&free, testVolume)
	deps.stop = stop
	deps.checkWAVersion = nil
	killOnHit := int32(1)
	if os.Getenv("L7_DOOR_KILL_ON_CALL") == "2" {
		killOnHit = 2
	}
	if killPoint != "none" {
		var hits int32
		deps.writeHook = func(point string) {
			if point == killPoint && atomic.AddInt32(&hits, 1) == killOnHit {
				_ = syscall.Kill(os.Getpid(), syscall.SIGKILL)
				select {}
			}
		}
	}

	switch mode {
	case "pair-only":
		deps.newClient = func(device *store.Device, _ waLog.Logger) providerClient {
			c := newScriptedClient(device)
			c.onConnect = func(c *scriptedProviderClient) error {
				go func() {
					c.emit(&events.QR{Codes: []string{"qr-code-1", "qr-code-2"}})
					time.Sleep(15 * time.Millisecond)
					notif := &waE2E.HistorySyncNotification{
						DirectPath:    proto.String("/v/t62/history-pair"),
						FileEncSHA256: []byte{1, 2, 3},
					}
					histEvt := &events.Message{
						Info: types.MessageInfo{
							MessageSource: types.MessageSource{Chat: chatA, Sender: chatA, IsFromMe: true},
							ID:            "hist-notif-1",
						},
						Message: &waE2E.Message{ProtocolMessage: &waE2E.ProtocolMessage{HistorySyncNotification: notif}},
					}
					c.emit(histEvt)
					jid := types.NewJID("15550009999", types.DefaultUserServer)
					jid.Device = 1
					device.ID = &jid
					device.Account = fakeAccountIdentity()
					_ = device.Save(context.Background())
					c.mu.Lock()
					c.loggedIn = true
					c.connected = true
					c.mu.Unlock()
					c.emit(&events.PairSuccess{})
				}()
				return nil
			}
			return c
		}
		if err := run([]string{"--pair-only"}, deps); err != nil {
			t.Fatalf("pair-only: %v", err)
		}
		return

	case "capture":
		markerText := os.Getenv("L7_DOOR_TEXT_MARKER")
		markerMedia := os.Getenv("L7_DOOR_MEDIA_MARKER")
		if markerText == "" {
			markerText = "DOOR_TEXT_MARKER_1"
		}
		if markerMedia == "" {
			markerMedia = "DOOR_MEDIA_MARKER_1"
		}
		deps.newClient = func(device *store.Device, _ waLog.Logger) providerClient {
			c := newScriptedClient(device)
			c.defaultData = []byte(markerMedia)
			c.joined = []*types.GroupInfo{{JID: groupChat, GroupName: types.GroupName{Name: "Studio Group"}}}
			c.historyByDP["/v/t62/history-pair"] = &waHistorySync.HistorySync{
				Conversations: []*waHistorySync.Conversation{{
					ID: proto.String(chatA.String()),
					Messages: []*waHistorySync.HistorySyncMsg{{Message: &waWeb.WebMessageInfo{
						Key:     &waCommon.MessageKey{ID: proto.String("hist-msg-1")},
						Message: &waE2E.Message{Conversation: proto.String("HIST_" + markerText)},
					}}},
				}},
			}
			c.onConnect = func(c *scriptedProviderClient) error {
				c.emit(&events.Connected{})
				c.emit(&events.GroupInfo{JID: groupChat, Name: &types.GroupName{Name: "Studio Group Renamed"}})
				if os.Getenv("L7_DOOR_KILL_ON_CALL") == "2" {
					c.emit(textEvent(chatA, "whole-committed", "WHOLE_"+markerText))
					time.Sleep(30 * time.Millisecond)
					c.emit(doorAudioEvent(chatA, "torn-second-audio", "/mms/audio/torn-2", len(markerMedia)))
				} else if os.Getenv("L7_DOOR_NO_EVENTS") != "1" {
					c.emit(textEvent(chatA, "live-text-1", "LIVE_"+markerText))
					c.emit(doorAudioEvent(chatA, "live-audio-1", "/mms/audio/live-1", len(markerMedia)))
				}
				close(stop)
				return nil
			}
			return c
		}
		if err := run([]string{"--capture-approved"}, deps); err != nil {
			t.Fatalf("capture in %s: %v", stateDir, err)
		}
	}
}

func runKillChild(t *testing.T, stateDir, scope, mode, killPoint string, extraEnv ...string) error {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestDoorKillSubprocessFixture$")
	env := append(os.Environ(),
		stateDirEnv+"="+stateDir,
		allowedChatsEnv+"="+scope,
		"L7_DOOR_MODE="+mode,
		"L7_DOOR_KILL_POINT="+killPoint,
	)
	cmd.Env = append(env, extraEnv...)
	out, err := cmd.CombinedOutput()
	if ctx.Err() != nil {
		t.Fatalf("kill child (%s/%s) timed out: %s", mode, killPoint, out)
	}
	if killPoint == "none" && err != nil {
		t.Fatalf("restart child (%s) failed: %v\n%s", mode, err, out)
	}
	return err
}

func assertKilledBySIGKILL(t *testing.T, err error, point string) {
	t.Helper()
	var exit *exec.ExitError
	if !errors.As(err, &exit) || exit.Sys().(syscall.WaitStatus).Signal() != syscall.SIGKILL {
		t.Fatalf("kill point %q: expected SIGKILL, got %v", point, err)
	}
}

func TestDoorTempFilesDoNotOutliveStartAfterKillBeforeAndAfterSync(t *testing.T) {
	chatA := types.NewJID("15551230001", types.DefaultUserServer)

	t.Run("killed after batch sync recovers whole batch on restart", func(t *testing.T) {
		stateDir := filepath.Join(t.TempDir(), "helper")
		seedPairedSession(t, stateDir)
		err := runKillChild(t, stateDir, chatA.String(), "capture", "batch_temp_after_sync",
			"L7_DOOR_TEXT_MARKER=SYNCED_WHOLE_MARKER")
		assertKilledBySIGKILL(t, err, "batch_temp_after_sync")

		// Confirm a leftover tagged leaf exists in spool/.tmp/ before restart and nothing published yet.
		spoolDir := filepath.Join(stateDir, spoolDirName)
		tmpDir := filepath.Join(spoolDir, spoolTmpDirName)
		if got := handoverRecordNames(t, spoolDir); len(got) != 0 {
			t.Fatalf("published before rename: %v", got)
		}
		if leaves := auditLeaves(t, tmpDir); len(leaves) == 0 {
			t.Fatal("expected leftover run leaf after kill between sync and rename")
		}

		// Restart with no new events: startup recovery publishes the whole batch and removes the leaf.
		_ = runKillChild(t, stateDir, chatA.String(), "capture", "none", "L7_DOOR_NO_EVENTS=1")
		if leaves := auditLeaves(t, tmpDir); len(leaves) != 0 {
			t.Fatalf("run leaf outlived restart: %v", leaves)
		}
		recs := readAllHandoverRecords(t, spoolDir)
		found := false
		for _, r := range recs {
			if strings.Contains(r.Text, "SYNCED_WHOLE_MARKER") {
				found = true
			}
		}
		if !found {
			t.Fatalf("synced batch record lost on restart: %+v", recs)
		}
	})

	t.Run("killed before ready discards unready batch and removes media temp on restart", func(t *testing.T) {
		stateDir := filepath.Join(t.TempDir(), "helper")
		seedPairedSession(t, stateDir)
		err := runKillChild(t, stateDir, chatA.String(), "capture", "media_temp",
			"L7_DOOR_MEDIA_MARKER=PARTIAL_MEDIA_MARKER")
		assertKilledBySIGKILL(t, err, "media_temp")

		spoolDir := filepath.Join(stateDir, spoolDirName)
		tmpDir := filepath.Join(spoolDir, spoolTmpDirName)
		leaves := auditLeaves(t, tmpDir)
		if len(leaves) != 1 {
			t.Fatalf("expected one leftover run leaf after kill during media write, got %v", leaves)
		}

		// Plant an unready batch directory inside that earlier leaf; per Ruling 1,
		// unready batches are discarded when the earlier leaf is settled and removed.
		buildingDir := filepath.Join(tmpDir, leaves[0], "building", "00000000000000000001")
		if err := os.MkdirAll(buildingDir, 0o700); err != nil {
			t.Fatal(err)
		}
		wholeLine, _ := json.Marshal(spoolRecord{
			RecordVersion: 2, ID: "unready-whole", ChatJID: chatA.String(),
			SenderJID: chatA.String(), Timestamp: "2026-12-08T10:00:00Z", Text: "UNREADY_BEFORE_TORN",
		})
		batchContent := append(append(wholeLine, '\n'), []byte(`{"id":"torn-last","chat_jid":"1555`)...)
		if err := os.WriteFile(filepath.Join(buildingDir, "records.jsonl"), batchContent, 0o600); err != nil {
			t.Fatal(err)
		}

		_ = runKillChild(t, stateDir, chatA.String(), "capture", "none", "L7_DOOR_NO_EVENTS=1")

		if after := auditLeaves(t, tmpDir); len(after) != 0 {
			t.Fatalf("run leaf outlived restart: %v", after)
		}
		recs := readAllHandoverRecords(t, spoolDir)
		for _, r := range recs {
			if r.ID == "unready-whole" || r.ID == "torn-last" || strings.Contains(r.Text, "UNREADY_BEFORE_TORN") {
				t.Fatalf("unready batch was published on restart: %+v", recs)
			}
		}
	})
}

// --- Wall 3: Scope checked in one place across all three roads, through run() ---

func TestDoorScopeCheckedAcrossAllThreeRoadsOnScopeShrink(t *testing.T) {
	chatA := types.NewJID("15551230001", types.DefaultUserServer)
	chatB := types.NewJID("15551230002", types.DefaultUserServer)

	t.Run("road 1: ready batch captured under prior scope delivers while fresh traffic for narrowed chat is dropped", func(t *testing.T) {
		stateDir := filepath.Join(t.TempDir(), "helper")
		seedPairedSession(t, stateDir)
		// Run 1 under chatA: killed after batch is ready with chatA record + media on disk.
		err := runKillChild(t, stateDir, chatA.String(), "capture", "batch_temp_after_sync",
			"L7_DOOR_TEXT_MARKER=CHAT_A_LIVE_MARKER", "L7_DOOR_MEDIA_MARKER=CHAT_A_MEDIA_MARKER")
		assertKilledBySIGKILL(t, err, "batch_temp_after_sync")

		// Run 2 under chatB only: chatA's ready batch settles (Ruling 1) while fresh chatA traffic is neither fetched nor written.
		client := runDoorCapture(t, stateDir, chatB.String(), time.Now, testVolume, func(c *scriptedProviderClient, stop chan struct{}) {
			c.defaultData = []byte("SHOULD_NOT_DOWNLOAD_A")
			c.onConnect = func(c *scriptedProviderClient) error {
				c.emit(&events.Connected{})
				c.emit(doorAudioEvent(chatA, "live-a-after-shrink", "/mms/audio/a-out", 10))
				c.emit(textEvent(chatB, "live-b-allowed", "CHAT_B_OK"))
				close(stop)
				return nil
			}
		})
		if client.downloadCount() != 0 {
			t.Fatalf("downloaded %d media files for out-of-scope chat A", client.downloadCount())
		}
		recs := readAllHandoverRecords(t, filepath.Join(stateDir, spoolDirName))
		var ids []string
		for _, r := range recs {
			ids = append(ids, r.ID)
		}
		if slices.Contains(ids, "live-a-after-shrink") || !slices.Contains(ids, "live-b-allowed") {
			t.Fatalf("unexpected records after scope shrink: %v", ids)
		}
	})

	t.Run("road 2: kept history notification drains only chats in current scope", func(t *testing.T) {
		stateDir := filepath.Join(t.TempDir(), "helper")
		seedPairedSession(t, stateDir)
		notif := &waE2E.HistorySyncNotification{
			DirectPath:    proto.String("/v/t62/hist-scope"),
			FileEncSHA256: []byte{9, 8, 7},
		}
		if err := keepHistorySyncNotification(stateDir, "hist-scope-1", notif); err != nil {
			t.Fatal(err)
		}

		client := runDoorCapture(t, stateDir, chatB.String(), time.Now, testVolume, func(c *scriptedProviderClient, stop chan struct{}) {
			c.mediaBytes["/mms/hist/a"] = []byte("HIST_A_MEDIA")
			c.mediaBytes["/mms/hist/b"] = []byte("HIST_B_MEDIA")
			c.historyByDP["/v/t62/hist-scope"] = &waHistorySync.HistorySync{
				Conversations: []*waHistorySync.Conversation{
					{
						ID: proto.String(chatA.String()),
						Messages: []*waHistorySync.HistorySyncMsg{{Message: &waWeb.WebMessageInfo{
							Key:     &waCommon.MessageKey{ID: proto.String("hist-a-1")},
							Message: doorAudioMessage("/mms/hist/a", 12),
						}}},
					},
					{
						ID: proto.String(chatB.String()),
						Messages: []*waHistorySync.HistorySyncMsg{{Message: &waWeb.WebMessageInfo{
							Key:     &waCommon.MessageKey{ID: proto.String("hist-b-1")},
							Message: doorAudioMessage("/mms/hist/b", 12),
						}}},
					},
				},
			}
			c.onConnect = func(c *scriptedProviderClient) error {
				c.emit(&events.Connected{})
				close(stop)
				return nil
			}
		})
		if !slices.Equal(client.downloads, []string{"/mms/hist/b"}) {
			t.Fatalf("history downloads = %v, want only /mms/hist/b", client.downloads)
		}
		recs := readAllHandoverRecords(t, filepath.Join(stateDir, spoolDirName))
		if len(recs) != 1 || recs[0].ChatJID != chatB.String() || recs[0].ID != "hist-b-1" {
			t.Fatalf("history records = %+v, want only chatB", recs)
		}
		if leaves := auditLeaves(t, filepath.Join(stateDir, historyPendingDir)); len(leaves) != 0 {
			t.Fatalf("history-pending leaves left behind: %v", leaves)
		}
	})

	t.Run("road 3: waiting media for removed chat is pruned at start and never fetched or written", func(t *testing.T) {
		stateDir := filepath.Join(t.TempDir(), "helper")
		seedPairedSession(t, stateDir)

		// Run 1 under chatA below disk floor: voice note queues in media-waiting.json.
		runDoorCapture(t, stateDir, chatA.String(), time.Now, 1024, func(c *scriptedProviderClient, stop chan struct{}) {
			c.mediaBytes["/mms/wait/a"] = []byte("WAITING_A_MEDIA")
			c.onConnect = func(c *scriptedProviderClient) error {
				c.emit(&events.Connected{})
				c.emit(doorAudioEvent(chatA, "wait-a-1", "/mms/wait/a", 15))
				close(stop)
				return nil
			}
		})
		// Drain run 1's initial waiting_for_disk record so spool/ is clean.
		spoolDir := filepath.Join(stateDir, spoolDirName)
		for _, name := range handoverRecordNames(t, spoolDir) {
			_ = os.Remove(filepath.Join(spoolDir, name))
		}
		if got := waitingRowCount(t, stateDir); got != 1 {
			t.Fatalf("expected 1 waiting row in media-waiting.db after low-disk run, got %d", got)
		}

		// Run 2 under chatB only with disk room restored: chatA MUST be pruned and NEVER fetched.
		client := runDoorCapture(t, stateDir, chatB.String(), time.Now, testVolume, func(c *scriptedProviderClient, stop chan struct{}) {
			c.mediaBytes["/mms/wait/a"] = []byte("WAITING_A_MEDIA")
			c.onConnect = func(c *scriptedProviderClient) error {
				c.emit(&events.Connected{})
				close(stop)
				return nil
			}
		})
		if client.downloadCount() != 0 {
			t.Fatalf("deferred drain fetched out-of-scope chatA media: %v", client.downloads)
		}
		if recs := readAllHandoverRecords(t, spoolDir); len(recs) != 0 {
			t.Fatalf("deferred drain published out-of-scope chatA records: %+v", recs)
		}
		if got := waitingRowCount(t, stateDir); got != 0 {
			t.Fatalf("out-of-scope entry survived in media-waiting.db: %d rows", got)
		}
	})
}

// --- Wall 5: Media completeness, no keys, later downloads, kept history drain, group/community scope ---

func TestDoorMediaCompletenessNoKeysAndLaterDownloads(t *testing.T) {
	stateDir := filepath.Join(t.TempDir(), "helper")
	seedPairedSession(t, stateDir)
	chat := types.NewJID("15551230001", types.DefaultUserServer)
	spoolDir := filepath.Join(stateDir, spoolDirName)

	// Run 1: below floor -> voice note waits, record carries zero keys.
	runDoorCapture(t, stateDir, chat.String(), time.Now, 1024, func(c *scriptedProviderClient, stop chan struct{}) {
		c.mediaBytes["/mms/deferred/1"] = []byte("DEFERRED_VOICE_BYTES")
		c.onConnect = func(c *scriptedProviderClient) error {
			c.emit(&events.Connected{})
			c.emit(doorAudioEvent(chat, "deferred-1", "/mms/deferred/1", 20))
			close(stop)
			return nil
		}
	})

	// Run 2: disk room back -> deferred download completes + live audio downloads; check completeness + zero keys.
	runDoorCapture(t, stateDir, chat.String(), time.Now, testVolume, func(c *scriptedProviderClient, stop chan struct{}) {
		c.mediaBytes["/mms/deferred/1"] = []byte("DEFERRED_VOICE_BYTES")
		c.mediaBytes["/mms/live/2"] = []byte("LIVE_VOICE_BYTES")
		c.onConnect = func(c *scriptedProviderClient) error {
			c.emit(&events.Connected{})
			c.emit(doorAudioEvent(chat, "live-2", "/mms/live/2", 16))
			close(stop)
			return nil
		}
	})

	rawRecords := handoverRecords(t, spoolDir)
	if len(rawRecords) < 3 {
		t.Fatalf("expected waiting + follow-up + live records, got %d", len(rawRecords))
	}
	seenOK := map[string]string{}
	for _, rec := range rawRecords {
		for _, forbidden := range []string{
			"media_key", "media_direct_path", "media_file_sha256",
			"media_file_enc_sha256", "media_key_timestamp", "secret_redacted",
		} {
			if _, present := rec[forbidden]; present {
				t.Fatalf("record %s leaked forbidden field %s", rec["id"], forbidden)
			}
		}
		var id, status, mediaPath string
		_ = json.Unmarshal(rec["id"], &id)
		_ = json.Unmarshal(rec["download_status"], &status)
		_ = json.Unmarshal(rec["media_path"], &mediaPath)
		if status == "ok" {
			if !filepath.IsLocal(mediaPath) || !strings.HasPrefix(mediaPath, "spool/") {
				t.Fatalf("media_path %q must be helper-relative inside spool/", mediaPath)
			}
			seenOK[id] = mediaPath
		}
	}
	if len(seenOK) != 2 {
		t.Fatalf("expected completed media for deferred-1 and live-2, got %v", seenOK)
	}
	if got := string(handoverFileBytes(t, filepath.Join(stateDir, seenOK["deferred-1"]))); got != "DEFERRED_VOICE_BYTES" {
		t.Fatalf("deferred media bytes = %q", got)
	}
	if got := string(handoverFileBytes(t, filepath.Join(stateDir, seenOK["live-2"]))); got != "LIVE_VOICE_BYTES" {
		t.Fatalf("live media bytes = %q", got)
	}
	if got := waitingRowCount(t, stateDir); got != 0 {
		t.Fatalf("media-waiting.db still has %d rows after drain", got)
	}
}

func TestDoorPairOnlyStagesHistoryAndCaptureDrainsIt(t *testing.T) {
	stateDir := filepath.Join(t.TempDir(), "helper")
	chatA := types.NewJID("15551230001", types.DefaultUserServer)
	_ = runKillChild(t, stateDir, chatA.String(), "pair-only", "none")

	if kept := keptHistoryNotificationsForTest(t, stateDir); len(kept) != 1 {
		t.Fatalf("expected 1 kept history notification from pair-only, got %d", len(kept))
	}
	_ = runKillChild(t, stateDir, chatA.String(), "capture", "none",
		"L7_DOOR_NO_EVENTS=1", "L7_DOOR_TEXT_MARKER=PAIR_HISTORY_MARKER")

	if leaves := auditLeaves(t, filepath.Join(stateDir, historyPendingDir)); len(leaves) != 0 {
		t.Fatalf("history-pending leaves survived capture start: %v", leaves)
	}
	recs := readAllHandoverRecords(t, filepath.Join(stateDir, spoolDirName))
	if len(recs) != 1 || recs[0].ID != "hist-msg-1" || !strings.Contains(recs[0].Text, "PAIR_HISTORY_MARKER") {
		t.Fatalf("drained history records = %+v", recs)
	}
}

func TestDoorScopeCommunityVsGroupThroughRun(t *testing.T) {
	stateDir := filepath.Join(t.TempDir(), "helper")
	seedPairedSession(t, stateDir)
	plainGroup := types.NewJID("120363000000000009", types.GroupServer)
	communityGroup := types.NewJID("120363000000000010", types.GroupServer)

	runDoorCapture(t, stateDir, "kind:group", time.Now, testVolume, func(c *scriptedProviderClient, stop chan struct{}) {
		c.groups[plainGroup] = &types.GroupInfo{JID: plainGroup, GroupName: types.GroupName{Name: "Plain"}}
		c.groups[communityGroup] = &types.GroupInfo{JID: communityGroup, GroupParent: types.GroupParent{IsParent: true}}
		c.onConnect = func(c *scriptedProviderClient) error {
			c.emit(&events.Connected{})
			c.emit(textEvent(plainGroup, "g-ok", "plain group"))
			c.emit(textEvent(communityGroup, "c-skip", "community group"))
			c.emit(&events.HistorySync{Data: &waHistorySync.HistorySync{
				Conversations: []*waHistorySync.Conversation{
					historyConversation(plainGroup.String(), "hg-ok"),
					historyConversation(communityGroup.String(), "hc-skip"),
				},
			}})
			close(stop)
			return nil
		}
	})

	recs := readAllHandoverRecords(t, filepath.Join(stateDir, spoolDirName))
	var ids []string
	for _, r := range recs {
		if r.RecordKind == recordKindChatName {
			if r.ChatJID != plainGroup.String() {
				t.Fatalf("unexpected name record for out-of-scope chat %s", r.ChatJID)
			}
			continue
		}
		ids = append(ids, r.ID)
	}
	slices.Sort(ids)
	if !slices.Equal(ids, []string{"g-ok", "hg-ok"}) {
		t.Fatalf("kind:group captured %v, want [g-ok hg-ok]", ids)
	}
}

// --- Wall 6: Pairing files refuse symlinks & only helper-table env vars are read ---

func TestDoorPairingFilesRefuseSymlinks(t *testing.T) {
	outsideDir := t.TempDir()
	outsideTarget := filepath.Join(outsideDir, "untouched.txt")
	if err := os.WriteFile(outsideTarget, []byte("untouched"), 0o600); err != nil {
		t.Fatal(err)
	}
	stateDir := filepath.Join(t.TempDir(), "helper")
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outsideTarget, filepath.Join(stateDir, qrPNGFileName)); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outsideTarget, filepath.Join(stateDir, "pairing-status.json")); err != nil {
		t.Fatal(err)
	}
	if _, err := writeQRPNG("fixture-code", stateDir); err == nil {
		t.Fatal("writeQRPNG followed symlink target")
	}
	writePairingStatus(stateDir, map[string]string{"status": "linked"})
	removePairOnlyQR(stateDir)

	if got := string(handoverFileBytes(t, outsideTarget)); got != "untouched" {
		t.Fatalf("symlink target was modified: %q", got)
	}
	if _, err := os.Lstat(filepath.Join(stateDir, qrPNGFileName)); err != nil {
		t.Fatalf("removePairOnlyQR removed symlink instead of refusing non-regular file: %v", err)
	}
}

func TestDoorRejectsMissingOrSymlinkStateDir(t *testing.T) {
	realDir := filepath.Join(t.TempDir(), "real")
	if err := os.MkdirAll(realDir, 0o700); err != nil {
		t.Fatal(err)
	}
	linkDir := filepath.Join(t.TempDir(), "link")
	if err := os.Symlink(realDir, linkDir); err != nil {
		t.Fatal(err)
	}
	t.Setenv(stateDirEnv, linkDir)
	t.Setenv(allowedChatsEnv, "*")
	if err := run([]string{"--capture-approved"}, defaultBridgeDeps()); err == nil || err.Error() != "state_dir_invalid" {
		t.Fatalf("symlink stateDir err = %v, want state_dir_invalid", err)
	}

	t.Setenv(stateDirEnv, "")
	for _, args := range [][]string{{"--list-chats"}, {"--unlink"}, {"--pair-only"}, {"--capture-approved"}} {
		if err := run(args, defaultBridgeDeps()); err == nil {
			t.Fatalf("args %v accepted empty state dir", args)
		}
	}
}

// Structural check (listed apart from door class tests): non-test Go files read
// only the two helper-table env vars and never call UserHomeDir, RemoveAll, or O_TRUNC.
func TestStructuralBridgeEnvAndDiskDiscipline(t *testing.T) {
	files, err := filepath.Glob("*.go")
	if err != nil {
		t.Fatal(err)
	}
	for _, file := range files {
		if strings.HasSuffix(file, "_test.go") {
			continue
		}
		raw, err := os.ReadFile(file)
		if err != nil {
			t.Fatal(err)
		}
		src := string(raw)
		for _, forbidden := range []string{
			"os.UserHomeDir(",
			"os.TempDir(",
			"os.Getwd(",
			"os.LookupEnv(",
			"os.RemoveAll(",
			"os.O_TRUNC",
			"OLYMPUS_WHATSAPP_NATIVE_CAPTURE",
			"OLYMPUS_NATIVE_SERVICE_INSTANCE_ID",
			"OLYMPUS_WHATSAPP_QR_STDOUT",
			"OLYMPUS_WHATSAPP_PAIR_TTY_QR",
			"whatsapp-live",
		} {
			if strings.Contains(src, forbidden) {
				t.Errorf("%s contains forbidden token %q", file, forbidden)
			}
		}
		// Any os.Getenv in production Go code must be stateDirEnv or allowedChatsEnv.
		for lineNum, line := range strings.Split(src, "\n") {
			if strings.Contains(line, "os.Getenv(") &&
				!strings.Contains(line, "os.Getenv(stateDirEnv)") &&
				!strings.Contains(line, "os.Getenv(allowedChatsEnv)") {
				t.Errorf("%s:%d reads unexpected env var: %s", file, lineNum+1, strings.TrimSpace(line))
			}
		}
	}
	_ = fmt.Sprintf
}
