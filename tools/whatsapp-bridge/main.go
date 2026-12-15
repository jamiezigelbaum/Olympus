// olympus-whatsapp-bridge: READ-ONLY personal-WhatsApp capture helper.
// Nothing is acknowledged to the provider before it is whole inside the hand-over
// (ready batch for live messages; framed inbox file for history notifications).
package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"mime"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
	"unicode"
	"unicode/utf8"

	_ "github.com/mattn/go-sqlite3"
	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/proto/waCompanionReg"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/store"
	"go.mau.fi/whatsmeow/store/sqlstore"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
	waLog "go.mau.fi/whatsmeow/util/log"
	"google.golang.org/protobuf/proto"
	"rsc.io/qr"
)

const (
	allowedChatsEnv               = "OLYMPUS_WHATSAPP_ALLOWED_CHAT_JIDS"
	stateDirEnv                   = "OLYMPUS_WHATSAPP_STATE_DIR"
	spoolDirName                  = "spool"
	spoolSeqName                  = "spool-seq"
	recordKindChatName            = "chat_name"
	qrFileName                    = "qr.txt"
	qrPNGFileName                 = "qr.png"
	sessionDBName                 = "session.db"
	readinessName                 = "native-service-readiness.json"
	whatsappCaptureReadinessKind  = "whatsapp_capture_service_readiness"
	readinessFileMode             = 0o600
	spoolQueueSize                = 4096
	connectBackoffMin             = 2 * time.Second
	connectBackoffMax             = 5 * time.Minute
	audioMediaReadableStemMax     = 64
	audioMediaNameAttempts        = 100
	previewTitleMaxBytes          = 256
	previewDescriptionMaxBytes    = 1024
	previewURLMaxBytes            = 1024
	reactionKeyMaxBytes           = 64
	senderContactNameMaxBytes     = 256
	reactionTargetIDMaxBytes      = 128
	reactionTargetChatJIDMaxBytes = 256
)

// spoolRecord is the wire format of one spool line (contract with v2/connectors/whatsapp/).
type groupParticipantRecord struct {
	JID         string `json:"jid,omitempty"`
	PhoneJID    string `json:"phone_jid,omitempty"`
	LID         string `json:"lid,omitempty"`
	DisplayName string `json:"display_name,omitempty"`
	Role        string `json:"role,omitempty"`
}

type groupRosterSnapshot struct {
	Participants   []groupParticipantRecord
	RosterComplete bool
	SyncedAtMS     int64
}

type spoolRecord struct {
	RecordVersion             int                      `json:"record_version,omitempty"`
	RecordKind                string                   `json:"record_kind,omitempty"`
	ID                        string                   `json:"id"`
	ChatJID                   string                   `json:"chat_jid"`
	ChatAltJID                string                   `json:"chat_alt_jid,omitempty"`
	ChatAltSource             string                   `json:"chat_alt_source,omitempty"`
	ChatName                  string                   `json:"chat_name"`
	Participants              []groupParticipantRecord `json:"participants,omitempty"`
	RosterComplete            *bool                    `json:"roster_complete,omitempty"`
	RosterSyncedAt            int64                    `json:"roster_synced_at,omitempty"`
	SenderJID                 string            `json:"sender_jid"`
	SenderAltJID              string            `json:"sender_alt_jid,omitempty"`
	SenderAltSource           string            `json:"sender_alt_source,omitempty"`
	SenderName                string            `json:"sender_name"`
	SenderContactName         string            `json:"sender_contact_name,omitempty"`
	FromMe                    bool              `json:"from_me"`
	Timestamp                 string            `json:"timestamp"`
	SavedAt                   string            `json:"saved_at,omitempty"`
	Text                      string            `json:"text"`
	Mentions                  map[string]string `json:"mentions,omitempty"`
	QuotedMessageID           string            `json:"quoted_message_id,omitempty"`
	QuotedAuthorJID           string            `json:"quoted_author_jid,omitempty"`
	QuotedAuthorAltJID        string            `json:"quoted_author_alt_jid,omitempty"`
	QuotedAuthorAltSource     string            `json:"quoted_author_alt_source,omitempty"`
	Forwarded                 bool              `json:"forwarded,omitempty"`
	ForwardedChannelJID       string            `json:"forwarded_channel_jid,omitempty"`
	ForwardedChannelName      string            `json:"forwarded_channel_name,omitempty"`
	MessageKind               string            `json:"message_kind,omitempty"`
	EditedTargetID            string            `json:"edited_target_id,omitempty"`
	PreviewTitle              string            `json:"preview_title,omitempty"`
	PreviewDescription        string            `json:"preview_description,omitempty"`
	PreviewURL                string            `json:"preview_url,omitempty"`
	MediaType                 string            `json:"media_type,omitempty"`
	MediaPath                 string            `json:"media_path,omitempty"`
	MediaMime                 string            `json:"media_mime,omitempty"`
	MediaDurationSeconds      uint32            `json:"media_duration_seconds,omitempty"`
	MediaSizeBytes            int64             `json:"media_size_bytes,omitempty"`
	DownloadStatus            string            `json:"download_status,omitempty"`
	ReactionTargetID          string            `json:"reaction_target_id,omitempty"`
	ReactionTargetChatJID     string            `json:"reaction_target_chat_jid,omitempty"`
	ReactionKey               string            `json:"reaction_key,omitempty"`
	ReactionRemoved           bool              `json:"reaction_removed,omitempty"`
	ReactionSenderTimestampMS int64             `json:"reaction_sender_timestamp_ms,omitempty"`
}

const (
	fullSyncDaysLimit   uint32 = 3650
	fullSyncSizeMbLimit uint32 = 10240
	storageQuotaMb      uint32 = 10240
)

func configureDeviceIdentity() {
	name := "Olympus Plugin"
	store.DeviceProps.Os, store.DeviceProps.PlatformType = &name, waCompanionReg.DeviceProps_DESKTOP.Enum()
	store.DeviceProps.RequireFullSync = proto.Bool(true)
	if store.DeviceProps.HistorySyncConfig == nil {
		store.DeviceProps.HistorySyncConfig = &waCompanionReg.DeviceProps_HistorySyncConfig{}
	}
	store.DeviceProps.HistorySyncConfig.FullSyncDaysLimit = proto.Uint32(fullSyncDaysLimit)
	store.DeviceProps.HistorySyncConfig.FullSyncSizeMbLimit = proto.Uint32(fullSyncSizeMbLimit)
	store.DeviceProps.HistorySyncConfig.StorageQuotaMb = proto.Uint32(storageQuotaMb)
	store.DeviceProps.HistorySyncConfig.SupportGroupHistory = proto.Bool(true)
	store.DeviceProps.HistorySyncConfig.OnDemandReady = proto.Bool(true)
}
func main() {
	if err := run(os.Args[1:], defaultBridgeDeps()); err != nil {
		log.Fatalf("olympus-whatsapp-bridge: %v", err)
	}
}

type bridgeDeps struct {
	newClient       func(device *store.Device, logger waLog.Logger) providerClient
	now             func() time.Time
	space           func(dir string) (free uint64, total uint64, err error)
	stop            <-chan struct{}
	writeHook       func(point string)
	checkWAVersion  func(ctx context.Context)
	WaitingPageSize int
	WaitingRowsRead func(int)
	listChats       func(stateDir string, container *sqlstore.Container) error
	unlink          func(stateDir string, container *sqlstore.Container) error
	pairOnly        func(stateDir string, container *sqlstore.Container) error
	capture         func(stateDir, spoolDir string, allowed map[string]struct{}, container *sqlstore.Container) error
}

func defaultBridgeDeps() bridgeDeps {
	return bridgeDeps{
		newClient: func(d *store.Device, l waLog.Logger) providerClient {
			return wrapWhatsmeowClient(whatsmeow.NewClient(d, l))
		},
		now: time.Now, space: defaultVolumeSpace, checkWAVersion: useCurrentWAVersion,
	}
}
func fillBridgeDeps(deps bridgeDeps) bridgeDeps {
	def := defaultBridgeDeps()
	if deps.newClient == nil {
		deps.newClient = def.newClient
	}
	if deps.now == nil {
		deps.now = def.now
	}
	if deps.space == nil {
		deps.space = def.space
	}
	return deps
}
func hookFor(onWrite func(string), point string) func() {
	if onWrite == nil {
		return nil
	}
	return func() { onWrite(point) }
}

func acquireBridgeRun(stateDir string, onWrite func(string)) (string, func() error, error) {
	unlock, err := holdBridgeSessionLock(stateDir)
	if err != nil {
		return "", nil, err
	}
	fail := func(err error) (string, func() error, error) { unlock(); return "", nil, err }
	tmpRoot, err := ensureTaggedParent(stateDir, spoolDirName, spoolTmpDirName)
	if err != nil {
		return fail(fmt.Errorf("preparing spool temp parent: %w", err))
	}
	closeReadOnly(tmpRoot)
	if err := settleEarlierLeaves(stateDir, onWrite); err != nil {
		return fail(err)
	}
	if _, err := readSpoolSeqStrict(stateDir); err != nil {
		return fail(err)
	}
	runLeaf, err := createTaggedLeaf(stateDir, spoolTmpRel)
	if err != nil {
		return fail(err)
	}
	return runLeaf, func() error {
		rmErr := removeEmptyLeaf(stateDir, runLeaf, onWrite)
		unlock()
		return rmErr
	}, nil
}

func closeContainer(container *sqlstore.Container) error {
	if container == nil {
		return nil
	}
	if err := container.Close(); err != nil {
		log.Printf("olympus-whatsapp-bridge: close session store: %v", err)
		return err
	}
	return nil
}
func deferRelease(release func() error, retErr *error) {
	if rerr := release(); rerr != nil {
		log.Printf("olympus-whatsapp-bridge: cleanup failed: %v", rerr)
		if *retErr == nil {
			*retErr = rerr
		}
	}
}
func lstatSessionDB(stateDir string) (os.FileInfo, error) {
	stateRoot, err := openHelperDirRoot(stateDir)
	if err != nil {
		return nil, err
	}
	info, lerr := stateRoot.Lstat(sessionDBName)
	closeReadOnly(stateRoot)
	return info, lerr
}

func cleanupUnlinkedState(ctx context.Context, stateDir string, onRowsRead func(int)) (bool, error) {
	info, lerr := lstatSessionDB(stateDir)
	if errors.Is(lerr, os.ErrNotExist) {
		return false, clearLinkState(stateDir, onRowsRead)
	}
	if lerr != nil {
		return false, fmt.Errorf("session_store_failed: %w", lerr)
	}
	if !isRegular(info) {
		return false, errors.New("session_store_failed")
	}
	container, err := openSessionContainer(filepath.Join(stateDir, sessionDBName))
	if err != nil {
		return false, fmt.Errorf("session_store_failed: %w", err)
	}
	device, derr := container.GetFirstDevice(ctx)
	if cerr := closeContainer(container); derr != nil {
		return false, fmt.Errorf("session_store_failed: %w", derr)
	} else if cerr != nil {
		return false, fmt.Errorf("session_store_failed: %w", cerr)
	}
	if device == nil || device.ID == nil {
		return false, clearLinkState(stateDir, onRowsRead)
	}
	return true, nil
}

func run(args []string, deps bridgeDeps) (retErr error) {
	deps = fillBridgeDeps(deps)
	flags := flag.NewFlagSet("olympus-whatsapp-bridge", flag.ContinueOnError)
	listChats := flags.Bool("list-chats", false, "list contact and joined-group metadata")
	pairOnly := flags.Bool("pair-only", false, "pair or verify the linked device, then exit")
	captureApproved := flags.Bool("capture-approved", false, "require and enforce an explicitly approved chat scope")
	unlink := flags.Bool("unlink", false, "log the linked device out and forget it locally")
	if err := flags.Parse(args); err != nil {
		return err
	}
	modeCount := 0
	for _, on := range []bool{*listChats, *pairOnly, *captureApproved, *unlink} {
		if on {
			modeCount++
		}
	}
	if modeCount != 1 {
		if modeCount > 1 {
			return errors.New("incompatible_modes")
		}
		return errors.New("approved_chat_scope_required")
	}

	var allowed map[string]struct{}
	if *captureApproved {
		var err error
		if allowed, err = parseApprovedCaptureChats(os.Getenv(allowedChatsEnv)); err != nil {
			return err
		}
	}
	stateDir, err := resolveStateDir(os.Getenv(stateDirEnv), *pairOnly || *captureApproved)
	if err != nil {
		return err
	}
	syscall.Umask(0o077)
	configureDeviceIdentity()
	if *unlink {
		return runUnlinkCLI(stateDir, deps)
	}
	if *listChats {
		if _, err := os.Lstat(stateDir); errors.Is(err, os.ErrNotExist) {
			return errors.New("session_not_paired")
		} else if err != nil {
			return fmt.Errorf("state_dir_unavailable: %w", err)
		}
	}
	runLeaf, release, err := acquireBridgeRun(stateDir, deps.writeHook)
	if err != nil {
		return err
	}
	defer deferRelease(release, &retErr)
	hasLinked, err := cleanupUnlinkedState(context.Background(), stateDir, deps.WaitingRowsRead)
	if err != nil {
		return err
	}
	dbPath := filepath.Join(stateDir, sessionDBName)
	if (*listChats && !hasLinked && deps.listChats == nil) || (*captureApproved && !hasLinked && deps.capture == nil) {
		return errors.New("session_not_paired")
	}
	if *listChats {
		if info, err := os.Lstat(dbPath); err != nil || !info.Mode().IsRegular() {
			return errors.New("session_not_paired")
		}
	}
	container, err := openSessionContainer(dbPath)
	if err != nil {
		if *listChats {
			return fmt.Errorf("session_store_failed: %w", err)
		}
		return fmt.Errorf("opening session store %s: %w", dbPath, err)
	}
	defer func() {
		if cerr := closeContainer(container); cerr != nil && retErr == nil {
			retErr = cerr
		}
	}()
	switch {
	case *listChats:
		if deps.listChats != nil {
			return deps.listChats(stateDir, container)
		}
		ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
		defer cancel()
		return runListChatsModeWith(ctx, container, stateDir, runLeaf, deps)
	case *pairOnly:
		if deps.pairOnly != nil {
			return deps.pairOnly(stateDir, container)
		}
		return runPairOnlyModeWith(stateDir, runLeaf, container, deps)
	default:
		spoolDir := filepath.Join(stateDir, spoolDirName)
		if deps.capture != nil {
			return deps.capture(stateDir, spoolDir, allowed, container)
		}
		return startCapture(stateDir, spoolDir, runLeaf, allowed, container, deps)
	}
}

func runUnlinkCLI(stateDir string, deps bridgeDeps) (retErr error) {
	if _, err := os.Lstat(stateDir); errors.Is(err, os.ErrNotExist) {
		fmt.Println(`{"removed_here":true}`)
		return nil
	} else if err != nil {
		return fmt.Errorf("state_dir_unavailable: %w", err)
	}
	_, release, err := acquireBridgeRun(stateDir, deps.writeHook)
	if err != nil {
		return err
	}
	released := false
	defer func() {
		if !released {
			deferRelease(release, &retErr)
		}
	}()
	confirmed := false
	if info, lerr := lstatSessionDB(stateDir); lerr == nil {
		if !isRegular(info) {
			return errors.New("session_store_failed")
		}
		container, err := openSessionContainer(filepath.Join(stateDir, sessionDBName))
		if err != nil {
			return fmt.Errorf("session_store_failed: %w", err)
		}
		if deps.unlink != nil {
			return errors.Join(deps.unlink(stateDir, container), closeContainer(container))
		}
		ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
		var uerr error
		confirmed, uerr = runUnlinkModeWith(ctx, container, deps)
		cancel()
		if err := errors.Join(uerr, closeContainer(container)); err != nil {
			return err
		}
	} else if !errors.Is(lerr, os.ErrNotExist) {
		return fmt.Errorf("session_store_failed: %w", lerr)
	}
	if err := emptyWaitingStore(stateDir, deps.WaitingRowsRead); err != nil {
		return fmt.Errorf("empty_waiting_store: %w", err)
	}
	if err := clearHelperState(stateDir); err != nil {
		return err
	}
	released = true
	if err := release(); err != nil {
		return err
	}
	reply := `{"removed_here":true}`
	if confirmed {
		reply = `{"unlinked":true}`
	}
	fmt.Println(reply)
	return nil
}

func runPairOnlyModeWith(stateDir, runLeaf string, container *sqlstore.Container, deps bridgeDeps) error {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if deps.stop != nil {
		var cancel context.CancelFunc
		ctx, cancel = context.WithCancel(ctx)
		defer cancel()
		go func() {
			select {
			case <-deps.stop:
				cancel()
			case <-ctx.Done():
			}
		}()
	}
	device, err := container.GetFirstDevice(ctx)
	if err != nil {
		writePairingStatusWith(stateDir, runLeaf, map[string]string{"status": "failed", "reason": "session_store_failed"}, deps.writeHook)
		return errors.New("session_store_failed")
	}
	if deps.checkWAVersion != nil {
		deps.checkWAVersion(ctx)
	}
	unsupported := make(chan string, 1)
	client := deps.newClient(device, &pairingDiagnosticLogger{stateDir: stateDir, leaf: runLeaf, unsupported: unsupported, onWrite: deps.writeHook})
	keepHistoryForCapture(ctx, client, stateDir, runLeaf, deps.writeHook, nil, nil)
	return runPairOnly(ctx, client, container, stateDir, runLeaf, unsupported, deps.writeHook)
}

func openSessionContainer(dbPath string) (*sqlstore.Container, error) {
	return sqlstore.New(context.Background(), "sqlite3", "file:"+dbPath+"?_foreign_keys=on", stderrWarnLogger{w: os.Stderr, module: "Database"})
}

type stderrWarnLogger struct {
	w      io.Writer
	module string
}

func (l stderrWarnLogger) Errorf(msg string, args ...interface{}) { l.write("ERROR", msg, args) }
func (l stderrWarnLogger) Warnf(msg string, args ...interface{})  { l.write("WARN", msg, args) }
func (l stderrWarnLogger) Infof(string, ...interface{})           {}
func (l stderrWarnLogger) Debugf(string, ...interface{})          {}
func (l stderrWarnLogger) Sub(module string) waLog.Logger {
	return stderrWarnLogger{w: l.w, module: l.module + "/" + module}
}
func (l stderrWarnLogger) write(level, msg string, args []interface{}) {
	if _, err := fmt.Fprintf(l.w, "[%s %s] %s\n", l.module, level, fmt.Sprintf(msg, args...)); err != nil {
		return
	}
}

func runPairOnly(ctx context.Context, client providerClient, container *sqlstore.Container, stateDir, runLeaf string, unsupported <-chan string, onWrite func(string)) (resultErr error) {
	defer removePairOnlyQR(stateDir)
	defer client.Disconnect()
	stopCancellation := context.AfterFunc(ctx, client.Disconnect)
	defer stopCancellation()
	defer func() {
		status := map[string]string{"status": "linked"}
		if resultErr != nil {
			status = map[string]string{"status": "failed", "reason": resultErr.Error()}
		}
		writePairingStatusWith(stateDir, runLeaf, status, onWrite)
	}()
	if client.DeviceID() == nil {
		qrCtx, cancel := context.WithTimeout(ctx, 5*time.Minute)
		defer cancel()
		incoming, overflow, removeHandler := pairingEvents(client)
		defer removeHandler()
		if err := client.ConnectContext(qrCtx); err != nil && !errors.Is(err, whatsmeow.ErrAlreadyConnected) {
			return errors.New("connect_failed")
		}
		var qrState pairingQRState
		timer := time.NewTimer(time.Hour)
		timer.Stop()
		defer timer.Stop()
		var expires <-chan time.Time
		displayNext := func() error {
			code, lifetime, ok := qrState.next()
			if !ok {
				return errors.New("pairing_timeout")
			}
			path, err := writeQRPNGWith(code, stateDir, runLeaf, onWrite)
			if err != nil {
				return errors.New("qr_artifact_failed")
			}
			emitPairingEvent(map[string]any{"event": "qr", "qr_png_path": path})
			timer.Reset(lifetime)
			expires = timer.C
			return nil
		}
		for paired := false; !paired; {
			select {
			case <-qrCtx.Done():
				if ctx.Err() != nil {
					return errors.New("pairing_cancelled")
				}
				return errors.New("pairing_timeout")
			case <-overflow:
				return errors.New("pairing_event_overflow")
			case step := <-unsupported:
				return errors.New("unsupported_" + step)
			case <-expires:
				if err := displayNext(); err != nil {
					return err
				}
			case raw := <-incoming:
				switch event := raw.(type) {
				case *events.QR:
					qrState.codes = append([]string(nil), event.Codes...)
					if err := displayNext(); err != nil {
						return err
					}
				case *events.RotateADVSecret:
					if !qrState.rotate(event.OldSecret, event.NewSecret) {
						return errors.New("qr_refresh_invalid")
					}
					writePairingStatusWith(stateDir, runLeaf, map[string]string{"status": "qr_refreshed", "step": "companion_reg_refresh"}, onWrite)
					if err := displayNext(); err != nil {
						return err
					}
				case *events.PairSuccess:
					paired = true
					emitPairingEvent(map[string]any{"event": "linked"})
				default:
					if code := pairingEventError(raw); code != "" {
						return errors.New(code)
					}
				}
			}
		}
	} else if err := client.ConnectContext(ctx); err != nil && !errors.Is(err, whatsmeow.ErrAlreadyConnected) {
		return errors.New("connect_failed")
	}

	if !waitForPairingAuthentication(ctx, func() bool { return client.IsConnected() && client.IsLoggedIn() }, 20*time.Second) {
		select {
		case step := <-unsupported:
			return errors.New("unsupported_" + step)
		default:
			return errors.New("authenticated_connection_not_confirmed")
		}
	}
	persisted, err := container.GetFirstDevice(ctx)
	if err != nil || persisted == nil || !pairingReceiptReady(client.IsLoggedIn(), client.DeviceID(), persisted.ID) {
		return errors.New("session_not_persisted")
	}
	client.Disconnect()
	removePairOnlyQR(stateDir)
	emitPairingEvent(map[string]any{
		"event": "ready", "status": "ready", "capture_started": false,
		"proof": map[string]bool{"authenticated": true, "device_persisted": true},
	})
	return nil
}

func waitForPairingAuthentication(ctx context.Context, ready func() bool, timeout time.Duration) bool {
	deadline, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	tick := time.NewTicker(100 * time.Millisecond)
	defer tick.Stop()
	for deadline.Err() == nil {
		if ready() {
			return true
		}
		select {
		case <-deadline.Done():
			return false
		case <-tick.C:
		}
	}
	return false
}

func pairingEvents(client providerClient) (<-chan any, <-chan struct{}, func()) {
	incoming := make(chan any, 16)
	overflow := make(chan struct{}, 1)
	id := client.AddEventHandler(func(raw any) {
		switch raw.(type) {
		case *events.QR, *events.RotateADVSecret, *events.PairSuccess, *events.PairError,
			*events.Disconnected, *events.ClientOutdated, *events.QRScannedWithoutMultidevice,
			*events.PairPasskeyRequest, *events.PairPasskeyConfirmation, *events.PairPasskeyError,
			*events.ConnectFailure, *events.LoggedOut, *events.TemporaryBan:
			select {
			case incoming <- raw:
			default:
				select {
				case overflow <- struct{}{}:
				default:
				}
			}
		}
	})
	return incoming, overflow, func() { client.RemoveEventHandler(id) }
}

type pairingQRState struct {
	codes   []string
	current string
}

func (state *pairingQRState) next() (string, time.Duration, bool) {
	if len(state.codes) == 0 {
		return "", 0, false
	}
	lifetime := 20 * time.Second
	if len(state.codes) == 6 {
		lifetime = 60 * time.Second
	}
	state.current, state.codes = state.codes[0], state.codes[1:]
	return state.current, lifetime, true
}
func (state *pairingQRState) rotate(oldSecret, newSecret string) bool {
	if oldSecret == "" || newSecret == "" || state.current == "" {
		return false
	}
	refreshed := append([]string{state.current}, state.codes...)
	for i, code := range refreshed {
		if strings.Count(code, oldSecret) != 1 {
			return false
		}
		refreshed[i] = strings.Replace(code, oldSecret, newSecret, 1)
	}
	state.codes = refreshed
	return true
}
func pairingEventError(raw any) string {
	switch raw.(type) {
	case *events.PairPasskeyRequest, *events.PairPasskeyConfirmation:
		return "unsupported_passkey_verification"
	case *events.ClientOutdated:
		return "client_outdated"
	case *events.QRScannedWithoutMultidevice:
		return "scan_requires_linked_devices"
	case *events.Disconnected:
		return "pairing_disconnected"
	case *events.PairError, *events.PairPasskeyError:
		return "pairing_failed"
	case *events.ConnectFailure, *events.LoggedOut, *events.TemporaryBan:
		return "link_rejected"
	}
	return ""
}

type pairingDiagnosticLogger struct {
	stateDir    string
	leaf        string
	unsupported chan<- string
	onWrite     func(string)
}

func (l *pairingDiagnosticLogger) Debugf(format string, args ...interface{}) {
	if format == "Rotating ADV secrets in remaining QR codes" && len(args) == 0 {
		writePairingStatusWith(l.stateDir, l.leaf, map[string]string{"status": "qr_refreshed", "step": "companion_reg_refresh"}, l.onWrite)
		return
	}
	if format != "Unhandled notification with type %s" || len(args) != 1 {
		return
	}
	if kind, ok := args[0].(string); ok && (kind == "companion_reg_refresh" || kind == "passkey_prologue_request") {
		writePairingStatusWith(l.stateDir, l.leaf, map[string]string{"status": "unsupported_link_step", "step": kind}, l.onWrite)
		emitPairingEvent(map[string]any{"event": "link_status", "status": "unsupported_link_step", "step": kind})
		select {
		case l.unsupported <- kind:
		default:
		}
	}
}
func (l *pairingDiagnosticLogger) Infof(string, ...interface{})  {}
func (l *pairingDiagnosticLogger) Warnf(string, ...interface{})  {}
func (l *pairingDiagnosticLogger) Errorf(string, ...interface{}) {}
func (l *pairingDiagnosticLogger) Sub(string) waLog.Logger       { return l }

func writePairingStatus(stateDir string, status map[string]string) {
	writePairingStatusWith(stateDir, "", status, nil)
}
func writePairingStatusWith(stateDir, leaf string, status map[string]string, onWrite func(string)) {
	data, err := json.Marshal(status)
	if err != nil {
		log.Printf("olympus-whatsapp-bridge: encode pairing status: %v", err)
		return
	}
	if err := writeFileAtomicInDir(stateDir, leaf, pairingStatusName, append(data, '\n'), hookFor(onWrite, "pairing_status")); err != nil {
		log.Printf("olympus-whatsapp-bridge: write pairing status: %v", err)
	}
}
func pairingReceiptReady(auth bool, cur, persisted *types.JID) bool {
	return auth && cur != nil && persisted != nil && cur.String() == persisted.String()
}
func emitPairingEvent(event map[string]any) {
	if payload, err := json.Marshal(event); err != nil {
		log.Printf("olympus-whatsapp-bridge: encode pairing event: %v", err)
	} else {
		fmt.Println(string(payload))
	}
}
func approvedCaptureChats(required bool) (map[string]struct{}, error) {
	if !required {
		return nil, nil
	}
	return parseApprovedCaptureChats(os.Getenv(allowedChatsEnv))
}

func parseApprovedCaptureChats(raw string) (map[string]struct{}, error) {
	value := strings.TrimSpace(raw)
	if value == "*" {
		return map[string]struct{}{"*": {}}, nil
	}
	allowed := make(map[string]struct{})
	for _, candidate := range strings.Split(value, ",") {
		candidate = strings.TrimSpace(candidate)
		if strings.HasPrefix(candidate, "kind") {
			if kind, ok := strings.CutPrefix(candidate, kindTokenPrefix); !ok || !validChatKind(kind) {
				return nil, errors.New("invalid_approved_chat_scope")
			}
			allowed[candidate] = struct{}{}
			continue
		}
		if candidate != "" {
			jid, err := types.ParseJID(candidate)
			if err != nil || jid.IsEmpty() || jid.User == "" {
				return nil, errors.New("invalid_approved_chat_scope")
			}
			allowed[jid.String()] = struct{}{}
		}
	}
	if len(allowed) == 0 {
		return nil, errors.New("approved_chat_scope_required")
	}
	return allowed, nil
}

func chatCaptureAllowed(chatJID string, allowed map[string]struct{}) bool {
	if allowed == nil {
		return true
	}
	if _, ok := allowed[chatJID]; ok {
		return true
	}
	jid, err := types.ParseJID(chatJID)
	if err != nil {
		_, all := allowed["*"]
		return all
	}
	return captureAllowed(jid, allowed, nil)
}

func existingSessionConnectedLogLine() string {
	return "olympus-whatsapp-bridge: connected with existing session"
}

func startCapture(stateDir, spoolDir, runLeaf string, allowed map[string]struct{}, container *sqlstore.Container, deps bridgeDeps) error {
	runCtx, cancel := context.WithCancel(context.Background())
	defer cancel()

	device, err := container.GetFirstDevice(runCtx)
	if err != nil {
		return fmt.Errorf("loading device from session store: %w", err)
	}
	if device == nil || device.ID == nil {
		return errors.New("session_not_paired")
	}
	client := deps.newClient(device, waLog.Stdout("Client", "INFO", true))
	defer forgetClientGroupNames(client)
	defer forgetClientCommunities(client)
	communityLookup := communityLookupFor(runCtx, client)
	allow := newScopeGate(allowed, communityLookup)
	writer := newSpoolWriter(spoolDir)
	writer.leaf, writer.now, writer.onWrite = runLeaf, deps.now, deps.writeHook
	writer.status.leaf, writer.status.now, writer.status.onWrite = runLeaf, deps.now, deps.writeHook
	fatalEvents := make(chan string, 1)
	writer.onFatal = func(reason string) { reportFatal(fatalEvents, reason) }
	audioStore := newAudioMediaStore(stateDir, client)
	defer audioStore.close()
	audioStore.allow, audioStore.decideScope, audioStore.allowed = allow, newScopeDecider(allowed, communityLookup), allowed
	audioStore.isConnected = client.IsConnected
	audioStore.setLeaf(runLeaf)
	audioStore.floor.space, audioStore.floor.status, audioStore.floor.onWrite = deps.space, writer.status, deps.writeHook
	audioStore.floor.configureWaiting(deps.WaitingPageSize, deps.WaitingRowsRead)
	audioStore.setWriteHook(deps.writeHook)
	cache := groupNamesFor(runCtx, client, stateDir)
	var initialChats []types.JID
	if cache != nil {
		cache.leaf, cache.allow, cache.now, cache.onWrite, cache.status = runLeaf, allow, deps.now, deps.writeHook, writer.status
		cache.publish = func(rec spoolRecord) {
			if err := writer.writeRecord(rec); err != nil {
				writer.status.recordError()
			}
		}
		initialChats = cache.knownChats()
	}
	unrecognized, uerr := countUnrecognizedHelperFiles(stateDir)
	if uerr != nil {
		log.Printf("olympus-whatsapp-bridge: count unrecognized helper files: %v", uerr)
		writer.status.recordError()
	}
	writer.status.setUnrecognizedFiles(unrecognized)
	audioStore.floor.onRoom = func() { audioStore.drainWaiting(runCtx, writer.writeRecord) }
	var bg sync.WaitGroup
	bg.Add(1)
	go func() { defer bg.Done(); audioStore.floor.watch(runCtx) }()
	writer.start()
	wakeHistory := make(chan struct{}, 1)
	keepHistoryForCapture(runCtx, client, stateDir, runLeaf, deps.writeHook, func() {
		select {
		case wakeHistory <- struct{}{}:
		default:
		}
	}, writer.status.recordError)
	markReady := readinessPublisherWithLeaf(stateDir, runLeaf, client.IsLoggedIn, fatalEvents, deps.writeHook)
	startupNamesDone := make(chan struct{})
	client.AddEventHandlerWithSuccessStatus(func(evt any) bool {
		return handleEventWithCapture(runCtx, client, audioStore, writer, fatalEvents, markReady, allowed, &bg, startupNamesDone, evt)
	})
	shutdown := func() {
		cancel()
		client.Disconnect()
		bg.Wait()
		writer.close()
	}
	if err := connectWithBackoff(runCtx, client); err != nil {
		close(startupNamesDone)
		shutdown()
		return err
	}
	log.Print(existingSessionConnectedLogLine())
	select {
	case reason := <-fatalEvents:
		close(startupNamesDone)
		shutdown()
		return errors.New(reason)
	default:
	}

	drainDone := make(chan struct{})
	bg.Add(1)
	go func() {
		defer bg.Done()
		defer close(drainDone)
		if cache != nil {
			cache.publishApprovedChats(initialChats)
		}
		close(startupNamesDone)
		drainKeptHistory(runCtx, client, audioStore, writer, allowed, stateDir)
		audioStore.drainWaiting(runCtx, writer.writeRecord)
		for {
			select {
			case <-wakeHistory:
				drainKeptHistory(runCtx, client, audioStore, writer, allowed, stateDir)
			case <-runCtx.Done():
				return
			default:
				if deps.stop != nil {
					return
				}
				select {
				case <-runCtx.Done():
					return
				case <-wakeHistory:
					drainKeptHistory(runCtx, client, audioStore, writer, allowed, stateDir)
				}
			}
		}
	}()

	if deps.stop != nil {
		select {
		case reason := <-fatalEvents:
			shutdown()
			return errors.New(reason)
		case <-deps.stop:
			<-drainDone
			shutdown()
		}
		select {
		case reason := <-fatalEvents:
			return errors.New(reason)
		default:
			return nil
		}
	}
	sig := make(chan os.Signal, 1)
	signal.Notify(sig, os.Interrupt, syscall.SIGTERM)
	defer signal.Stop(sig)
	select {
	case s := <-sig:
		log.Printf("olympus-whatsapp-bridge: received %v, shutting down", s)
		shutdown()
		return nil
	case reason := <-fatalEvents:
		shutdown()
		return errors.New(reason)
	}
}

func readinessPublisher(stateDir string, authenticated func() bool, fatalEvents chan string, onWrite func(string)) func() {
	return readinessPublisherWithLeaf(stateDir, "", authenticated, fatalEvents, onWrite)
}
func readinessPublisherWithLeaf(stateDir, leaf string, authenticated func() bool, fatalEvents chan string, onWrite func(string)) func() {
	var readyOnce sync.Once
	return func() {
		if authenticated() {
			readyOnce.Do(func() {
				if err := writeReadinessReceiptWith(stateDir, leaf, "", onWrite); err != nil {
					reportFatal(fatalEvents, "could not publish capture readiness; check the private state directory")
				}
			})
		}
	}
}

type nativeServiceReadiness struct {
	Kind       string `json:"kind"`
	InstanceID string `json:"instance_id,omitempty"`
	PID        int    `json:"pid"`
	Paired     bool   `json:"paired"`
	Connected  bool   `json:"connected"`
}

func writeReadinessReceipt(stateDir, instanceID string) error {
	return writeReadinessReceiptWith(stateDir, "", instanceID, nil)
}
func writeReadinessReceiptWith(stateDir, leaf, instanceID string, onWrite func(string)) error {
	payload, err := json.Marshal(nativeServiceReadiness{
		Kind: whatsappCaptureReadinessKind, InstanceID: instanceID, PID: os.Getpid(), Paired: true, Connected: true,
	})
	if err != nil {
		return fmt.Errorf("encoding readiness receipt: %w", err)
	}
	return writeFileAtomicInDir(stateDir, leaf, readinessName, append(payload, '\n'), hookFor(onWrite, "readiness"))
}

func resolveStateDir(raw string, create bool) (string, error) {
	dir := strings.TrimSpace(raw)
	if dir == "" {
		return "", errors.New("state_dir_required")
	}
	if !filepath.IsAbs(dir) {
		return "", errors.New("state_dir_must_be_absolute")
	}
	dir = filepath.Clean(dir)
	if info, err := os.Lstat(dir); err == nil {
		if !isRealDir(info) {
			return "", errors.New("state_dir_invalid")
		}
		return dir, nil
	} else if !errors.Is(err, os.ErrNotExist) {
		return "", fmt.Errorf("state_dir_unavailable: %w", err)
	}
	if !create {
		return dir, nil
	}
	return dir, os.MkdirAll(dir, 0o700)
}

func connectWithBackoff(ctx context.Context, client providerClient) error {
	for backoff := connectBackoffMin; ; backoff = min(backoff*2, connectBackoffMax) {
		err := client.Connect()
		if err == nil || errors.Is(err, whatsmeow.ErrAlreadyConnected) {
			return nil
		}
		log.Printf("olympus-whatsapp-bridge: connect failed (%v); retrying in %s", err, backoff)
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(backoff):
		}
	}
}
func handleEvent(ctx context.Context, client providerClient, audioStore *audioMediaStore, writer *spoolWriter, fatalEvents chan<- string, markReady func(), allowed map[string]struct{}, evt any) {
	handleEventWithCapture(ctx, client, audioStore, writer, fatalEvents, markReady, allowed, nil, nil, evt)
}

func handleEventWithCapture(ctx context.Context, client providerClient, audioStore *audioMediaStore, writer *spoolWriter, fatalEvents chan<- string, markReady func(), allowed map[string]struct{}, bg *sync.WaitGroup, startupNamesDone <-chan struct{}, evt any) bool {
	switch v := evt.(type) {
	case *events.Message:
		if historySyncNotificationOf(v) != nil {
			return true
		}
		switch decideCaptureScope(v.Info.Chat, allowed, communityLookupFor(ctx, client)) {
		case scopeNo:
			return true
		case scopeUnknown:
			if writer != nil {
				writer.status.recordError()
			}
			log.Print("olympus-whatsapp-bridge: live_scope_lookup_failed")
			return false
		}
		if writer != nil {
			groupNamesFor(ctx, client, helperDirOf(writer.spoolDir))
		}
		rec, ok, err := buildSpoolRecordStrict(ctx, lookupsFromClient(ctx, client, nil), audioStore, v)
		if err != nil {
			if writer != nil {
				writer.status.recordError()
			}
			reportFatal(fatalEvents, "waiting_media_write_failed")
			return false
		}
		return !ok || writer.writeRecord(rec) == nil
	case *events.GroupInfo:
		if v.Name != nil && strings.TrimSpace(v.Name.Name) != "" && writer != nil {
			if cache := groupNamesFor(ctx, client, helperDirOf(writer.spoolDir)); cache != nil {
				cache.remember(v.JID, v.Name.Name)
			}
		}
	case *events.HistorySync:
		if v.Data != nil && writer != nil {
			_, err := spoolHistorySync(ctx, client, audioStore, writer, allowed, v.Data)
			return err == nil
		}
	case *events.Disconnected:
		writer.markConnected(false)
		log.Print("olympus-whatsapp-bridge: disconnected; whatsmeow auto-reconnect will retry with backoff")
	case *events.Connected:
		writer.markConnected(true)
		log.Print("olympus-whatsapp-bridge: connected")
		if writer != nil {
			if cache := groupNamesFor(ctx, client, helperDirOf(writer.spoolDir)); cache != nil {
				runSeed := func() {
					if bg != nil {
						defer bg.Done()
					}
					if startupNamesDone != nil {
						select {
						case <-startupNamesDone:
						case <-ctx.Done():
							return
						}
					}
					cache.seedFromJoined()
				}
				if bg != nil {
					bg.Add(1)
				}
				go runSeed()
			}
		}
		if markReady != nil {
			markReady()
		}
	case *events.LoggedOut:
		writer.markConnected(false)
		reportFatal(fatalEvents, "logged out by the phone (Linked Devices); restart the daemon and re-pair")
	case *events.StreamReplaced:
		writer.markConnected(false)
		reportFatal(fatalEvents, "stream replaced: another client connected with this session; restarting")
	}
	return true
}

var groupNameRecordSeq atomic.Uint64

func newGroupNameRecord(chat types.JID, name string, roster *groupRosterSnapshot, now func() time.Time) spoolRecord {
	if now == nil {
		now = time.Now
	}
	ts := now().UTC()
	rec := spoolRecord{
		RecordVersion: spoolRecordVersion, RecordKind: recordKindChatName,
		ID:      fmt.Sprintf("group-name:%s:%d:%d", chat.String(), ts.UnixNano(), groupNameRecordSeq.Add(1)),
		ChatJID: chat.String(), ChatName: name, Timestamp: ts.Format(time.RFC3339),
		SavedAt: ts.Format(time.RFC3339Nano), MessageKind: "system",
	}
	if roster != nil {
		complete := roster.RosterComplete
		rec.Participants = roster.Participants
		rec.RosterComplete = &complete
		rec.RosterSyncedAt = roster.SyncedAtMS
	}
	return rec
}
func reportFatal(fatalEvents chan<- string, reason string) {
	select {
	case fatalEvents <- reason:
	default:
	}
}
func recordFromMessage(ctx context.Context, client providerClient, audioStore *audioMediaStore, evt *events.Message) (spoolRecord, bool) {
	return buildSpoolRecord(ctx, lookupsFromClient(ctx, client, nil), audioStore, evt)
}
func (rec *spoolRecord) applyLinkPreview(ext *waE2E.ExtendedTextMessage) {
	if ext != nil && ext.GetText() != "" {
		rec.PreviewTitle = sanitizePreviewField(ext.GetTitle(), previewTitleMaxBytes)
		rec.PreviewDescription = sanitizePreviewField(ext.GetDescription(), previewDescriptionMaxBytes)
		rec.PreviewURL = sanitizePreviewField(ext.GetMatchedText(), previewURLMaxBytes)
	}
}
func (rec *spoolRecord) applyReaction(reaction *waE2E.ReactionMessage) {
	if reaction == nil {
		return
	}
	key := reaction.GetKey()
	rec.ReactionTargetID = sanitizePreviewField(key.GetID(), reactionTargetIDMaxBytes)
	rec.ReactionTargetChatJID = sanitizePreviewField(key.GetRemoteJID(), reactionTargetChatJIDMaxBytes)
	rec.ReactionRemoved = reaction.GetText() == ""
	if !rec.ReactionRemoved {
		rec.ReactionKey = sanitizePreviewField(reaction.GetText(), reactionKeyMaxBytes)
	}
	rec.ReactionSenderTimestampMS = reaction.GetSenderTimestampMS()
}
func sanitizePreviewField(value string, maxBytes int) string {
	if value == "" || maxBytes <= 0 {
		return ""
	}
	var b strings.Builder
	b.Grow(min(len(value), maxBytes))
	for _, r := range value {
		if unicode.IsControl(r) {
			continue
		}
		if n := utf8.RuneLen(r); n < 0 || b.Len()+n > maxBytes {
			break
		}
		b.WriteRune(r)
	}
	return strings.TrimSpace(b.String())
}
func (rec *spoolRecord) applyAudioCapture(r audioCaptureResult) {
	rec.MediaMime, rec.MediaDurationSeconds, rec.MediaSizeBytes, rec.DownloadStatus, rec.MediaPath = r.MediaMime, r.MediaDurationSeconds, r.MediaSizeBytes, r.DownloadStatus, r.MediaPath
}

func classifyPayload(msg *waE2E.Message) (string, string, bool) {
	if msg == nil {
		return "", "", false
	}
	if t := msg.GetConversation(); t != "" {
		return t, "", true
	}
	if ext := msg.GetExtendedTextMessage(); ext != nil && ext.GetText() != "" {
		return ext.GetText(), "", true
	}
	switch {
	case msg.GetImageMessage() != nil:
		return msg.GetImageMessage().GetCaption(), "image", true
	case msg.GetVideoMessage() != nil:
		return msg.GetVideoMessage().GetCaption(), "video", true
	case msg.GetPtvMessage() != nil:
		return msg.GetPtvMessage().GetCaption(), "video_note", true
	case msg.GetAudioMessage() != nil:
		return "", "audio", true
	case msg.GetDocumentMessage() != nil:
		return msg.GetDocumentMessage().GetCaption(), "document", true
	case captionedDocument(msg) != nil:
		return captionedDocument(msg).GetCaption(), "document", true
	case msg.GetStickerMessage() != nil:
		return "", "sticker", true
	case msg.GetContactMessage() != nil, msg.GetContactsArrayMessage() != nil:
		return "", "contact", true
	case msg.GetLocationMessage() != nil, msg.GetLiveLocationMessage() != nil:
		return "", "location", true
	case msg.GetPollCreationMessage() != nil, msg.GetPollCreationMessageV2() != nil, msg.GetPollCreationMessageV3() != nil:
		return "", "poll", true
	case msg.GetReactionMessage() != nil:
		return "", "reaction", true
	case msg.GetEventMessage() != nil:
		return "", "event", true
	}
	return "", "", false
}

type mentionResolver func(types.JID) string

func mentionedJIDsFromMessage(msg *waE2E.Message) []string {
	return messageContextInfo(msg).GetMentionedJID()
}
func captionedDocument(msg *waE2E.Message) *waE2E.DocumentMessage {
	return msg.GetDocumentWithCaptionMessage().GetMessage().GetDocumentMessage()
}

func resolveMentionsInText(text string, mentionedJIDs []string, resolve mentionResolver) (string, map[string]string) {
	replacements := map[string]string{}
	for _, rawJID := range mentionedJIDs {
		jid, ok := parseMentionJID(rawJID)
		if !ok || jid.User == "" {
			continue
		}
		if display := strings.TrimSpace(resolve(jid)); display != "" && strings.Contains(text, "@"+jid.User) {
			replacements[jid.User] = display
			text = strings.ReplaceAll(text, "@"+jid.User, "@"+display)
		}
	}
	if len(replacements) == 0 {
		return text, nil
	}
	return text, replacements
}
func parseMentionJID(raw string) (types.JID, bool) {
	text := strings.TrimSpace(raw)
	if text == "" {
		return types.JID{}, false
	}
	if jid, err := types.ParseJID(text); err == nil {
		return jid, true
	}
	if !strings.Contains(text, "@") {
		return types.JID{User: text, Server: types.HiddenUserServer}, true
	}
	return types.JID{}, false
}
func contactInfoDisplayName(c types.ContactInfo) string {
	for _, s := range []string{c.FullName, c.PushName, c.BusinessName, c.FirstName} {
		if s != "" {
			return s
		}
	}
	return ""
}

type audioMediaStore struct {
	helperDir, dir, leaf string
	relDir               []string
	downloader           mediaDownloader
	floor                *mediaFloor
	allow                scopeGate
	decideScope          scopeDecider
	allowed              map[string]struct{}
	isConnected          func() bool
	onWrite              func(string)
	images, video        *audioMediaStore
}

func (store *audioMediaStore) close() {
	if store != nil && store.floor != nil {
		store.floor.close()
	}
}
func (store *audioMediaStore) setLeaf(leaf string) {
	if store == nil {
		return
	}
	if store.floor != nil {
		store.floor.mu.Lock()
		store.floor.leaf = leaf
		store.floor.mu.Unlock()
	}
	for _, sub := range []*audioMediaStore{store, store.images, store.video} {
		if sub != nil {
			sub.leaf = leaf
		}
	}
}
func (store *audioMediaStore) setWriteHook(fn func(string)) {
	if store == nil {
		return
	}
	for _, sub := range []*audioMediaStore{store, store.images, store.video} {
		if sub != nil {
			sub.onWrite = fn
		}
	}
}

type capturableMedia interface {
	whatsmeow.DownloadableMessage
	GetMimetype() string
	GetFileLength() uint64
	GetMediaKeyTimestamp() int64
}
type audioCaptureResult struct {
	MediaPath, MediaMime, DownloadStatus string
	MediaDurationSeconds                 uint32
	MediaSizeBytes                       int64
}

func newAudioMediaStore(stateDir string, downloader mediaDownloader) *audioMediaStore {
	floor := newMediaFloor(stateDir)
	mk := func(kind string) *audioMediaStore {
		return &audioMediaStore{
			helperDir: stateDir, dir: filepath.Join(stateDir, spoolDirName, "media", kind),
			relDir: []string{spoolDirName, "media", kind}, downloader: downloader, floor: floor,
		}
	}
	s := mk("audio")
	s.images, s.video = mk("images"), mk("video")
	return s
}
func (store *audioMediaStore) capture(ctx context.Context, chatJID, messageID string, audio *waE2E.AudioMessage) audioCaptureResult {
	return store.captureMedia(ctx, chatJID, messageID, audio, audio.GetSeconds())
}

func (store *audioMediaStore) captureMedia(ctx context.Context, chatJID, messageID string, media capturableMedia, seconds uint32) audioCaptureResult {
	result := audioCaptureResult{MediaMime: media.GetMimetype(), MediaDurationSeconds: seconds, MediaSizeBytes: int64(media.GetFileLength())}
	if store == nil || store.downloader == nil {
		result.DownloadStatus = "failed:not_configured"
		return result
	}
	path, size, err := store.download(ctx, chatJID, messageID, result.MediaMime, media)
	if errors.Is(err, errWaitingForDisk) {
		result.DownloadStatus = mediaWaitingStatus
		store.floor.noteWaiting()
		return result
	}
	if err != nil {
		result.DownloadStatus = "failed:" + classifyDownloadError(err)
		return result
	}
	result.MediaSizeBytes, result.MediaPath, result.DownloadStatus = size, path, "ok"
	return result
}

func mediaFileStem(chatJID, messageID string) string {
	sum := sha256.Sum256([]byte(normalizeChatJID(chatJID) + "\x00" + messageID))
	readable := safeMediaFileStem(messageID)
	if len(readable) > audioMediaReadableStemMax {
		readable = readable[:audioMediaReadableStemMax]
	}
	return readable + "-" + hex.EncodeToString(sum[:8])
}
func normalizeChatJID(value string) string {
	jid := strings.ToLower(strings.TrimSpace(value))
	at := strings.LastIndex(jid, "@")
	if at <= 0 {
		return jid
	}
	user := jid[:at]
	if device := strings.Index(user, ":"); device != -1 {
		user = user[:device]
	}
	return user + "@" + jid[at+1:]
}
func classifyDownloadError(err error) string {
	text := strings.ToLower(err.Error())
	switch {
	case strings.Contains(text, "url"):
		return "no_url"
	case strings.Contains(text, "too large"):
		return "too_large"
	case strings.Contains(text, "permission"):
		return "permission"
	case strings.Contains(text, "timeout") || strings.Contains(text, "deadline"):
		return "timeout"
	default:
		return "download"
	}
}
func safeMediaFileStem(id string) string {
	var b strings.Builder
	for _, r := range id {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_' || r == '.' {
			b.WriteRune(r)
		} else {
			b.WriteByte('_')
		}
	}
	if b.Len() == 0 {
		return "message"
	}
	return b.String()
}

var audioMimeExtensions = map[string]string{
	"audio/ogg": ".ogg", "audio/opus": ".opus", "audio/mpeg": ".mp3", "audio/mp3": ".mp3",
	"audio/mp4": ".m4a", "audio/x-m4a": ".m4a", "audio/aac": ".aac",
	"audio/wav": ".wav", "audio/x-wav": ".wav", "audio/webm": ".webm",
}

func extensionFromMime(mediaMime string) string {
	mediaType, _, err := mime.ParseMediaType(mediaMime)
	if err != nil || mediaType == "" {
		mediaType = mediaMime
	}
	if ext, ok := audioMimeExtensions[strings.ToLower(mediaType)]; ok {
		return ext
	}
	if exts, err := mime.ExtensionsByType(mediaType); err == nil && len(exts) > 0 {
		return exts[0]
	}
	return ".bin"
}

type contactLookup interface {
	GetContact(ctx context.Context, user types.JID) (types.ContactInfo, error)
}

type lidLookup interface {
	GetPNForLID(ctx context.Context, lid types.JID) (types.JID, error)
}

func lookupContact(ctx context.Context, contacts contactLookup, lids lidLookup, jid types.JID, label string) (types.ContactInfo, bool) {
	if contacts == nil {
		return types.ContactInfo{}, false
	}
	jid = jid.ToNonAD()
	if jid.Server == types.HiddenUserServer {
		if lids == nil {
			return types.ContactInfo{}, false
		}
		pn, err := lids.GetPNForLID(ctx, jid)
		if err != nil || pn.IsEmpty() {
			return types.ContactInfo{}, false
		}
		jid = pn
	}
	if jid.Server != types.DefaultUserServer {
		return types.ContactInfo{}, false
	}
	contact, err := contacts.GetContact(ctx, jid)
	if err != nil {
		log.Printf("olympus-whatsapp-bridge: lookup %s: %v", label, err)
		return types.ContactInfo{}, false
	}
	return contact, contact.Found
}

func chatDisplayNameFromStores(ctx context.Context, contacts contactLookup, lids lidLookup, chat types.JID) string {
	if c, ok := lookupContact(ctx, contacts, lids, chat, "contact display name"); ok {
		return contactInfoDisplayName(c)
	}
	return ""
}
func savedNameFromStores(ctx context.Context, contacts contactLookup, lids lidLookup, sender types.JID) string {
	if c, ok := lookupContact(ctx, contacts, lids, sender, "sender contact"); ok {
		return sanitizePreviewField(c.FullName, senderContactNameMaxBytes)
	}
	return ""
}
func helperDirOf(spoolDir string) string {
	if clean := filepath.Clean(spoolDir); filepath.Base(clean) == spoolDirName {
		return filepath.Dir(clean)
	} else {
		return clean
	}
}
func spoolSeqPath(stateDir string) string { return filepath.Join(stateDir, spoolSeqName) }

func readSpoolSeqStrict(stateDir string) (uint64, error) {
	stateRoot, err := openHelperDirRoot(stateDir)
	if err != nil {
		return 0, err
	}
	defer closeReadOnly(stateRoot)
	raw, err := stateRoot.ReadFile(spoolSeqName)
	if err == nil {
		n, perr := strconv.ParseUint(strings.TrimSpace(string(raw)), 10, 64)
		if perr != nil {
			return 0, fmt.Errorf("parsing %s: %w", spoolSeqName, perr)
		}
		return n, nil
	}
	if !errors.Is(err, os.ErrNotExist) {
		return 0, fmt.Errorf("reading %s: %w", spoolSeqName, err)
	}
	spoolRoot, oerr := openNoFollowDir(stateRoot, spoolDirName)
	if oerr != nil {
		return 0, ignoreNotExist(oerr)
	}
	defer closeReadOnly(spoolRoot)
	var maxSeq uint64
	err = forEachRootDirName(spoolRoot, func(name string) error {
		if len(name) == 26 && strings.HasSuffix(name, ".jsonl") {
			if n, perr := strconv.ParseUint(name[:20], 10, 64); perr == nil && n > maxSeq {
				maxSeq = n
			}
		}
		return nil
	})
	return maxSeq, err
}

func readSpoolSeq(path string) uint64 {
	if n, err := readSpoolSeqStrict(filepath.Dir(path)); err == nil {
		return n
	}
	return 0
}
func settleEarlierLeaves(stateDir string, onWrite func(string)) error {
	return forEachTaggedLeafAt(stateDir, spoolTmpRel, onWrite, func(oldLeaf string) error {
		if err := settleReadyBatchesInLeaf(stateDir, oldLeaf, onWrite); err != nil {
			return err
		}
		return removeBridgeOwnedAt(stateDir, removeLeafTree, spoolTmpRel, oldLeaf, nil, onWrite)
	})
}

type spoolWriter struct {
	spoolDir, leaf   string
	leafBatchSeq     uint64
	status           *captureStatus
	now              func() time.Time
	onWrite, onFatal func(string)

	mu             sync.Mutex
	closed, failed bool
	running        atomic.Bool
	failErr        error
	stopCh, doneCh chan struct{}
	closeOnce      sync.Once
}

func newSpoolWriter(spoolDir string) *spoolWriter {
	return &spoolWriter{spoolDir: spoolDir, status: newCaptureStatus(spoolDir), now: time.Now, stopCh: make(chan struct{}), doneCh: make(chan struct{})}
}
func (w *spoolWriter) writeRecord(rec spoolRecord) error { return w.writeBatch([]spoolRecord{rec}) }
func (w *spoolWriter) start() {
	w.running.Store(true)
	go w.run()
}
func (w *spoolWriter) run() {
	w.running.Store(true)
	defer close(w.doneCh)
	w.status.run(w.stopCh)
}
func (w *spoolWriter) markConnected(connected bool) {
	if w != nil {
		w.status.setConnected(connected)
	}
}
func (w *spoolWriter) close() {
	w.closeOnce.Do(func() {
		w.mu.Lock()
		w.closed = true
		w.mu.Unlock()
		close(w.stopCh)
		if w.running.Load() {
			<-w.doneCh
		}
	})
}

func settleReadyBatchesInLeaf(stateDir, oldLeaf string, onWrite func(string)) error {
	for {
		leafRoot, err := openTaggedLeaf(stateDir, spoolTmpRel, oldLeaf)
		if err != nil {
			return ignoreNotExist(err)
		}
		readyRoot, err := openNoFollowDir(leafRoot, "ready")
		closeReadOnly(leafRoot)
		if err != nil {
			return ignoreNotExist(err)
		}
		var nextBatch string
		err = forEachRootEntry(readyRoot, func(name string, info os.FileInfo) error {
			if isRealDir(info) && (nextBatch == "" || name < nextBatch) {
				nextBatch = name
			}
			return nil
		})
		closeReadOnly(readyRoot)
		if err != nil || nextBatch == "" {
			return err
		}
		if err := publishReadyBatch(stateDir, oldLeaf, nextBatch, onWrite); err != nil {
			return err
		}
	}
}

func publishReadyBatch(stateDir, leaf, batchID string, onWrite func(string)) error {
	leafRoot, err := openTaggedLeaf(stateDir, spoolTmpRel, leaf)
	if err != nil {
		return err
	}
	batchRoot, err := walkNoFollowDirs(leafRoot, "ready", batchID)
	if err != nil {
		return ignoreNotExist(err)
	}
	recInfo, rerr := batchRoot.Lstat("records.jsonl")
	closeReadOnly(batchRoot)
	if rerr != nil && !errors.Is(rerr, os.ErrNotExist) {
		return rerr
	}
	if rerr == nil {
		if !isRegular(recInfo) {
			return fmt.Errorf("non-regular ready batch record file in %s", batchID)
		}
		if _, err := linkBatchMediaToHandover(stateDir, leaf, batchID, onWrite); err != nil {
			return err
		}
		spoolRoot, err := openTaggedParent(stateDir, spoolDirName)
		if err != nil {
			return err
		}
		defer closeReadOnly(spoolRoot)
		curSeq, err := readSpoolSeqStrict(stateDir)
		if err != nil {
			return err
		}
		next := curSeq + 1
		for {
			if _, statErr := spoolRoot.Lstat(fmt.Sprintf("%020d.jsonl", next)); errors.Is(statErr, os.ErrNotExist) {
				break
			} else if statErr != nil {
				return statErr
			}
			next++
		}
		if err := writeFileAtomicInDir(stateDir, leaf, spoolSeqName, []byte(fmt.Sprintf("%d\n", next)), hookFor(onWrite, "spool_seq")); err != nil {
			return fmt.Errorf("persisting spool sequence %s: %w", spoolSeqPath(stateDir), err)
		}
		finalBase := fmt.Sprintf("%020d.jsonl", next)
		srcRel := spoolTmpDirName + "/" + leaf + "/ready/" + batchID + "/records.jsonl"
		if err := renameToNewInRoot(spoolRoot, srcRel, finalBase); err != nil {
			return fmt.Errorf("publishing batch %s: %w", finalBase, err)
		}
		if err := syncDir(filepath.Join(stateDir, spoolDirName)); err != nil {
			return err
		}
		if onWrite != nil {
			onWrite("batch_after_record_move")
		}
	}
	return removeBridgeOwned(stateDir, removeDirInLeaf, spoolTmpRel, leaf, []string{"ready", batchID})
}

func (w *spoolWriter) writeBatch(batch []spoolRecord) error {
	if len(batch) == 0 {
		return nil
	}
	w.mu.Lock()
	if w.failed || w.closed {
		err := w.failErr
		if !w.failed {
			err = errors.New("spool_writer_closed")
		}
		w.mu.Unlock()
		return err
	}
	for start := 0; start < len(batch); start += spoolQueueSize {
		if err := w.writeBatchChunkLocked(batch[start:min(start+spoolQueueSize, len(batch))]); err != nil {
			w.failed, w.failErr = true, err
			onFatal := w.onFatal
			w.mu.Unlock()
			log.Printf("olympus-whatsapp-bridge: spool_write_failed: %v", err)
			if onFatal != nil {
				onFatal("spool_write_failed")
			}
			return err
		}
	}
	w.mu.Unlock()
	return nil
}

func (w *spoolWriter) writeBatchChunkLocked(batch []spoolRecord) (retErr error) {
	clock := w.now
	if clock == nil {
		clock = time.Now
	}
	nowStr, prepared := clock().UTC().Format(time.RFC3339Nano), make([]spoolRecord, len(batch))
	for i, rec := range batch {
		if rec.SavedAt == "" {
			rec.SavedAt = nowStr
		}
		prepared[i] = rec
	}
	helperDir := helperDirOf(w.spoolDir)
	tmpParent, err := ensureTaggedParent(helperDir, spoolDirName, spoolTmpDirName)
	if err != nil {
		return fmt.Errorf("preparing spool dir %s: %w", w.spoolDir, err)
	}
	closeReadOnly(tmpParent)
	useLeaf, leafRoot, releaseLeaf, err := openOrCreateRunLeaf(helperDir, w.leaf)
	if err != nil {
		return err
	}
	defer func() {
		if cerr := releaseLeaf(); cerr != nil && retErr == nil {
			retErr = cerr
		}
	}()
	w.leafBatchSeq++
	batchID := fmt.Sprintf("%020d", w.leafBatchSeq)
	buildDir, err := ensureSubdirInLeaf(leafRoot, "building", batchID)
	if err != nil {
		return err
	}
	defer closeReadOnly(buildDir)
	promoted := false
	defer func() {
		if !promoted {
			if cerr := removeBridgeOwned(helperDir, removeDirInLeaf, spoolTmpRel, useLeaf, []string{"building", batchID}); cerr != nil {
				log.Printf("olympus-whatsapp-bridge: cleanup unready batch %s: %v", batchID, cerr)
			}
		}
	}()
	for _, rec := range prepared {
		if rec.MediaPath != "" {
			if err := moveMediaIntoBatch(leafRoot, batchID, rec.MediaPath, w.leaf != ""); err != nil {
				return fmt.Errorf("staging batch media %s: %w", rec.MediaPath, err)
			}
		}
	}
	if err := writeBatchRecords(buildDir, w.spoolDir, batchID, prepared, w.onWrite); err != nil {
		return err
	}
	leafPath := filepath.Join(helperDir, spoolDirName, spoolTmpDirName, useLeaf)
	if err := syncDir(filepath.Join(leafPath, "building", batchID)); err != nil {
		return err
	}
	readyParent, err := ensureSubdirInLeaf(leafRoot, "ready")
	if err != nil {
		return err
	}
	closeReadOnly(readyParent)
	if err := renameToNewInRoot(leafRoot, "building/"+batchID, "ready/"+batchID); err != nil {
		return fmt.Errorf("marking batch ready %s: %w", batchID, err)
	}
	promoted = true
	if err := syncDir(filepath.Join(leafPath, "ready")); err != nil {
		return err
	}
	if w.onWrite != nil {
		w.onWrite("batch_temp_after_sync")
	}
	return publishReadyBatch(helperDir, useLeaf, batchID, w.onWrite)
}
func writeBatchRecords(buildDir *os.Root, spoolDir, batchID string, prepared []spoolRecord, onWrite func(string)) error {
	recFile, err := buildDir.OpenFile("records.jsonl", os.O_RDWR|os.O_CREATE|os.O_EXCL|noFollowFlag, 0o600)
	if err != nil {
		return fmt.Errorf("creating batch records in %s: %w", spoolDir, err)
	}
	fail := func(err error) error { return errors.Join(err, recFile.Close()) }
	if err := recFile.Chmod(0o600); err != nil {
		return fail(err)
	}
	for i, rec := range prepared {
		line, err := json.Marshal(rec)
		if err != nil {
			return fail(fmt.Errorf("encoding spool record: %w", err))
		}
		if onWrite != nil && i == len(prepared)-1 && len(line) > 2 {
			half := len(line) / 2
			if _, err := recFile.Write(line[:half]); err != nil {
				return fail(fmt.Errorf("writing batch records %s: %w", batchID, err))
			}
			onWrite("batch_temp_before_sync")
			line = line[half:]
		}
		if _, err := recFile.Write(append(line, '\n')); err != nil {
			return fail(fmt.Errorf("writing batch records %s: %w", batchID, err))
		}
	}
	if err := recFile.Sync(); err != nil {
		return fail(fmt.Errorf("fsync batch %s: %w", batchID, err))
	}
	if err := recFile.Close(); err != nil {
		return fmt.Errorf("closing batch %s: %w", batchID, err)
	}
	return nil
}

func writeQRPNG(code, stateDir string) (string, error) {
	return writeQRPNGWith(code, stateDir, "", nil)
}
func writeQRPNGWith(code, stateDir, leaf string, onWrite func(string)) (string, error) {
	encoded, err := qr.Encode(code, qr.L)
	if err != nil {
		return "", err
	}
	if err := writeFileAtomicInDir(stateDir, leaf, qrPNGFileName, encoded.PNG(), hookFor(onWrite, "pairing_qr")); err != nil {
		return "", err
	}
	return filepath.Join(stateDir, qrPNGFileName), nil
}
func removePairOnlyQR(stateDir string) {
	if err := removeBridgeOwned(stateDir, removeRootStateFile, nil, "", []string{qrPNGFileName}); err != nil {
		log.Print("olympus-whatsapp-bridge: could not remove pairing QR")
	}
}
func runUnlinkMode(ctx context.Context, container *sqlstore.Container) error {
	_, err := runUnlinkModeWith(ctx, container, defaultBridgeDeps())
	return err
}
func runUnlinkModeWith(ctx context.Context, container *sqlstore.Container, deps bridgeDeps) (bool, error) {
	device, err := container.GetFirstDevice(ctx)
	if err != nil {
		return false, errors.New("session_store_failed")
	}
	if device == nil || device.ID == nil {
		return false, nil
	}
	client := deps.newClient(device, waLog.Noop)
	client.SetManualHistorySyncDownload(true)
	client.SetDisableManualHistorySyncReceipt(true)
	defer client.Disconnect()
	if client.ConnectContext(ctx) == nil &&
		waitForPairingAuthentication(ctx, func() bool { return client.IsConnected() && client.IsLoggedIn() }, 20*time.Second) &&
		client.Logout(ctx) == nil {
		return true, nil
	}
	cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
	defer cancel()
	if err := device.Delete(cleanup); err != nil {
		return false, errors.New("session_store_failed")
	}
	return false, nil
}
