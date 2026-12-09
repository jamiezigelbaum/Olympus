// olympus-whatsapp-bridge: READ-ONLY personal-WhatsApp capture daemon.
//
// Connects to WhatsApp as a linked device (whatsmeow, unofficial client — a
// risk the owner explicitly accepted) and appends one JSON line per incoming or
// outgoing message to a local spool. The TypeScript side
// (v2/connectors/whatsapp/) reads the spool; the shared
// connector-store machinery does storage and search. This process is the ONLY
// part of Olympus that talks to WhatsApp.
//
// READ-ONLY GUARANTEE: this daemon never sends messages, never marks chats
// read, and exposes one local control only: an owner-only Unix socket that
// answers a media download for Olympus (media_serve.go: the bytes of media a
// spool line names, and nothing else; no HTTP, no other IPC). It imports
// whatsmeow only to receive. The protocol-level acks whatsmeow emits
// internally to keep the session alive are the unavoidable minimum; nothing
// here calls SendMessage, MarkRead, SendPresence, or any other outbound API.
// Keep it that way: a capture daemon with a send path is an attack surface.
//
// Spool format: ${state dir}/spool/YYYY-MM-DD.jsonl, one JSON object per line:
//
//	{"record_version":2,"id","chat_jid","chat_alt_jid","chat_alt_source","chat_name",
//	 "sender_jid","sender_alt_jid","sender_alt_source","sender_name","sender_contact_name",
//	 "from_me","timestamp" (RFC3339), "text", "mentions" (only when mentions resolve),
//	 "quoted_message_id","quoted_author_jid","quoted_author_alt_jid","quoted_author_alt_source",
//	 "forwarded","forwarded_channel_jid","forwarded_channel_name",
//	 "message_kind","edited_target_id" (edit lines only),
//	 "preview_title","preview_description","preview_url" (only when present),
//	 "media_type" (only on non-text lines),
//	 "reaction_target_id","reaction_target_chat_jid","reaction_key",
//	 "reaction_removed","reaction_sender_timestamp_ms" (reaction lines only)}
//
// Files are named by RECEIVE date (UTC wall clock), not message timestamp, so
// only the newest file ever grows — that append-only ordering is what makes
// the TypeScript connector's "file:line" cursor resumable. Non-text payloads
// (images, voice notes, documents, ...) are recorded with a media_type note
// and their caption as the text (empty when there is none); protocol-only
// noise (key distribution, receipts) is not spooled at all. Beside the spool
// files, capture-status.json says whether capture is connected and how many
// messages a full queue dropped (capture_status.go). Batches are fsynced before the writer sleeps. Restarts can
// re-deliver recent offline messages; downstream ingest dedupes on the
// WhatsApp message id, so duplicate spool lines are harmless.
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
	"rsc.io/qr"
)

const (
	// Only the two environment names in WhatsApp's row of the engine's table of
	// helpers are read by the bridge: the helper's folder and its chat scope.
	allowedChatsEnv = "OLYMPUS_WHATSAPP_ALLOWED_CHAT_JIDS"
	stateDirEnv     = "OLYMPUS_WHATSAPP_STATE_DIR"

	spoolDirName       = "spool"
	spoolSeqName       = "spool-seq"
	completionFileName = "completion.json"
	recordKindChatName = "chat_name"
	qrFileName         = "qr.txt"
	qrPNGFileName      = "qr.png"
	sessionDBName      = "session.db"
	readinessName      = "native-service-readiness.json"

	whatsappCaptureReadinessKind = "whatsapp_capture_service_readiness"
	readinessFileMode            = 0o600

	spoolQueueSize    = 4096
	connectBackoffMin = 2 * time.Second
	connectBackoffMax = 5 * time.Minute

	// The readable part of a saved file's name; the chat-scoped hash after it
	// is what keeps names unique.
	audioMediaReadableStemMax = 64
	audioMediaNameAttempts    = 100

	previewTitleMaxBytes       = 256
	previewDescriptionMaxBytes = 1024
	previewURLMaxBytes         = 1024

	// The connector turns reaction_key into a shared reaction token, which the
	// store caps at 64 CHARACTERS (UTF-16 code units). A UTF-8 rune is never
	// shorter in bytes than in UTF-16 code units, so a 64-BYTE bound here can
	// never emit a token the store would refuse.
	reactionKeyMaxBytes           = 64
	senderContactNameMaxBytes     = 256
	reactionTargetIDMaxBytes      = 128
	reactionTargetChatJIDMaxBytes = 256
)

// spoolRecord is the wire format of one spool line. Field names are a contract
// with v2/connectors/whatsapp/ — fields are added, never renamed or removed.
type spoolRecord struct {
	// Schema version of this record. Absent on older spools (v1); 2 adds
	// sender/chat alt ids with provenance, quote id + author ids (never text),
	// forward flag + channel, and edit records.
	RecordVersion   int    `json:"record_version,omitempty"`
	RecordKind      string `json:"record_kind,omitempty"`
	ID              string `json:"id"`
	ChatJID         string `json:"chat_jid"`
	ChatAltJID      string `json:"chat_alt_jid,omitempty"`
	ChatAltSource   string `json:"chat_alt_source,omitempty"`
	ChatName        string `json:"chat_name"`
	SenderJID       string `json:"sender_jid"`
	SenderAltJID    string `json:"sender_alt_jid,omitempty"`
	SenderAltSource string `json:"sender_alt_source,omitempty"`
	SenderName      string `json:"sender_name"`
	// The sender's name as saved in this phone's contacts, which is what a
	// chat export shows; absent for the owner and for a sender not saved.
	SenderContactName     string            `json:"sender_contact_name,omitempty"`
	FromMe                bool              `json:"from_me"`
	Timestamp             string            `json:"timestamp"`
	SavedAt               string            `json:"saved_at,omitempty"`
	Text                  string            `json:"text"`
	Mentions              map[string]string `json:"mentions,omitempty"`
	QuotedMessageID       string            `json:"quoted_message_id,omitempty"`
	QuotedAuthorJID       string            `json:"quoted_author_jid,omitempty"`
	QuotedAuthorAltJID    string            `json:"quoted_author_alt_jid,omitempty"`
	QuotedAuthorAltSource string            `json:"quoted_author_alt_source,omitempty"`
	Forwarded             bool              `json:"forwarded,omitempty"`
	ForwardedChannelJID   string            `json:"forwarded_channel_jid,omitempty"`
	ForwardedChannelName  string            `json:"forwarded_channel_name,omitempty"`
	MessageKind           string            `json:"message_kind,omitempty"`
	EditedTargetID        string            `json:"edited_target_id,omitempty"`
	PreviewTitle          string            `json:"preview_title,omitempty"`
	PreviewDescription    string            `json:"preview_description,omitempty"`
	PreviewURL            string            `json:"preview_url,omitempty"`
	MediaType             string            `json:"media_type,omitempty"`
	MediaPath             string            `json:"media_path,omitempty"`
	MediaMime             string            `json:"media_mime,omitempty"`
	MediaDurationSeconds  uint32            `json:"media_duration_seconds,omitempty"`
	MediaSizeBytes        int64             `json:"media_size_bytes,omitempty"`
	DownloadStatus        string            `json:"download_status,omitempty"`
	// Reaction payload. Present only on media_type "reaction" lines, which stay
	// empty-text records with every required field populated so an older
	// connector build still counts them as valid (it just ignores these).
	// Removal is the explicit boolean, never an empty reaction_key: "the key is
	// missing" and "this reaction was taken back" must not be the same state.
	ReactionTargetID          string `json:"reaction_target_id,omitempty"`
	ReactionTargetChatJID     string `json:"reaction_target_chat_jid,omitempty"`
	ReactionKey               string `json:"reaction_key,omitempty"`
	ReactionRemoved           bool   `json:"reaction_removed,omitempty"`
	ReactionSenderTimestampMS int64  `json:"reaction_sender_timestamp_ms,omitempty"`

	// Unexported acceptance completions carried through the queue into the
	// batch's completion.json before ready rename (Rule 1). Never serialized
	// into records.jsonl.
	retireWaiting *waitingRowCompletion
	retireHistory *historyFileCompletion
}

type waitingRowCompletion struct {
	Seq     int64  `json:"seq"`
	ChatJID string `json:"chat_jid"`
	MsgID   string `json:"msg_id"`
}

type historyFileCompletion struct {
	Leaf string `json:"leaf"`
	Name string `json:"name"`
}

type batchCompletion struct {
	WaitingRows  []waitingRowCompletion  `json:"waiting_rows,omitempty"`
	HistoryFiles []historyFileCompletion `json:"history_files,omitempty"`
}

func configureDeviceIdentity() {
	name := "Olympus Plugin"
	store.DeviceProps.Os = &name
	// UNKNOWN is displayed as "Other device"; DESKTOP uses the supplied name.
	store.DeviceProps.PlatformType = waCompanionReg.DeviceProps_DESKTOP.Enum()
}

func main() {
	if err := run(os.Args[1:], defaultBridgeDeps()); err != nil {
		log.Fatalf("olympus-whatsapp-bridge: %v", err)
	}
}

// bridgeDeps holds the narrow seams between run() and the host/provider.
// Production uses defaultBridgeDeps(); tests supply a scripted providerClient
// (and optional clock, disk-space, stop signal, or write hook) and call run()
// directly — the exact function main() calls with nothing between.
type bridgeDeps struct {
	newClient       func(device *store.Device, logger waLog.Logger) providerClient
	now             func() time.Time
	space           func(dir string) (free uint64, total uint64, err error)
	stop            <-chan struct{}
	writeHook       func(point string)
	checkWAVersion  func(ctx context.Context)
	WaitingPageSize int
	WaitingRowsRead func(int)
	// Optional mode overrides kept for narrow dispatch/locking unit tests.
	listChats func(stateDir string, container *sqlstore.Container) error
	unlink    func(stateDir string, container *sqlstore.Container) error
	pairOnly  func(stateDir string, container *sqlstore.Container) error
	capture   func(stateDir, spoolDir string, allowed map[string]struct{}, container *sqlstore.Container) error
}

func defaultBridgeDeps() bridgeDeps {
	return bridgeDeps{
		newClient: func(device *store.Device, logger waLog.Logger) providerClient {
			return wrapWhatsmeowClient(whatsmeow.NewClient(device, logger))
		},
		now:            time.Now,
		space:          defaultVolumeSpace,
		checkWAVersion: useCurrentWAVersion,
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

// acquireBridgeRun is the single lock-taking entry point for every bridge mode
// (Ruling 2). Holding the session lock, it verifies the spool/.tmp parent,
// settles and removes every earlier leaf, and creates this run's one leaf.
// The returned release function removes this run's leaf, releases the lock,
// and reports any cleanup error.
func acquireBridgeRun(stateDir string, onWrite func(string)) (string, func() error, error) {
	unlock, err := holdBridgeSessionLock(stateDir)
	if err != nil {
		return "", nil, err
	}
	tmpRoot, err := ensureTaggedParent(stateDir, spoolDirName, spoolTmpDirName)
	if err != nil {
		unlock()
		return "", nil, fmt.Errorf("preparing spool temp parent: %w", err)
	}
	closeReadOnly(tmpRoot)
	if err := settleEarlierLeaves(stateDir, onWrite); err != nil {
		unlock()
		return "", nil, err
	}
	runLeaf, err := createTaggedLeaf(stateDir, spoolTmpRel)
	if err != nil {
		unlock()
		return "", nil, err
	}
	release := func() error {
		rmErr := removeBridgeOwnedAt(stateDir, removeLeafTree, spoolTmpRel, runLeaf, nil, onWrite)
		unlock()
		return rmErr
	}
	return runLeaf, release, nil
}

// closeContainer closes a whatsmeow session container and logs any close error.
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

// cleanupUnlinkedState inspects session.db while holding bridge.lock (Rule 6).
// An unreadable session store is an error (Rule 5), never an absent link. If
// no linked device is present, link-owned state (waiting rows, kept history,
// group-names.json) is cleared before anything else runs.
func cleanupUnlinkedState(ctx context.Context, stateDir string, onRowsRead func(int)) (bool, error) {
	stateRoot, err := openHelperDirRoot(stateDir)
	if err != nil {
		return false, err
	}
	info, lerr := stateRoot.Lstat(sessionDBName)
	closeReadOnly(stateRoot)
	if errors.Is(lerr, os.ErrNotExist) {
		if err := clearLinkState(stateDir, onRowsRead); err != nil {
			return false, err
		}
		return false, nil
	}
	if lerr != nil {
		return false, fmt.Errorf("session_store_failed: %w", lerr)
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
		return false, errors.New("session_store_failed")
	}
	dbPath := filepath.Join(stateDir, sessionDBName)
	container, err := openSessionContainer(dbPath)
	if err != nil {
		return false, fmt.Errorf("session_store_failed: %w", err)
	}
	device, derr := container.GetFirstDevice(ctx)
	cerr := closeContainer(container)
	if derr != nil {
		return false, fmt.Errorf("session_store_failed: %w", derr)
	}
	if cerr != nil {
		return false, fmt.Errorf("session_store_failed: %w", cerr)
	}
	if device == nil || device.ID == nil {
		if err := clearLinkState(stateDir, onRowsRead); err != nil {
			return false, err
		}
		return false, nil
	}
	return true, nil
}

// run parses the command line and starts exactly one mode:
//
//	--pair-only         pair or verify the linked device, then exit; never captures
//	--unlink            log the linked device out of WhatsApp and forget it; never captures
//	--list-chats        list contact and joined-group metadata; never captures
//	--capture-approved  capture, only for the chats named in the approved scope
//
// Only the two environment names in WhatsApp's row of the engine's table of
// helpers are read here (OLYMPUS_WHATSAPP_STATE_DIR and
// OLYMPUS_WHATSAPP_ALLOWED_CHAT_JIDS). A missing or relative folder or missing
// scope fails before touching disk or any provider.
func run(args []string, deps bridgeDeps) (retErr error) {
	deps = fillBridgeDeps(deps)
	flags := flag.NewFlagSet("olympus-whatsapp-bridge", flag.ContinueOnError)
	listChats := flags.Bool("list-chats", false, "list contact and joined-group metadata from an already linked account; never captures messages")
	pairOnly := flags.Bool("pair-only", false, "pair or verify the linked device, then exit without capturing messages")
	captureApproved := flags.Bool("capture-approved", false, "require and enforce an explicitly approved chat scope")
	unlink := flags.Bool("unlink", false, "log the linked device out of WhatsApp, removing it from the phone's linked devices, and forget it here")
	if err := flags.Parse(args); err != nil {
		return err
	}
	modeCount := 0
	for _, on := range []bool{*listChats, *pairOnly, *captureApproved, *unlink} {
		if on {
			modeCount++
		}
	}
	if modeCount > 1 {
		return errors.New("incompatible_modes")
	}
	if modeCount == 0 {
		return errors.New("approved_chat_scope_required")
	}

	var allowed map[string]struct{}
	if *captureApproved {
		var err error
		if allowed, err = parseApprovedCaptureChats(os.Getenv(allowedChatsEnv)); err != nil {
			return err
		}
		if allowed == nil {
			return errors.New("approved_chat_scope_required")
		}
	}

	rawStateDir := os.Getenv(stateDirEnv)
	createStateDir := *pairOnly || *captureApproved
	stateDir, err := resolveStateDir(rawStateDir, createStateDir)
	if err != nil {
		return err
	}

	// The linked-device store and every derivative written by this process are
	// secret-bearing local state. Keep owner-only modes on every write.
	syscall.Umask(0o077)
	configureDeviceIdentity()

	if *listChats {
		if _, err := os.Lstat(stateDir); errors.Is(err, os.ErrNotExist) {
			return errors.New("session_not_paired")
		} else if err != nil {
			return fmt.Errorf("state_dir_unavailable: %w", err)
		}
		runLeaf, release, err := acquireBridgeRun(stateDir, deps.writeHook)
		if err != nil {
			return err
		}
		defer func() {
			if rerr := release(); rerr != nil {
				log.Printf("olympus-whatsapp-bridge: cleanup failed: %v", rerr)
				if retErr == nil {
					retErr = rerr
				}
			}
		}()
		hasLinked, err := cleanupUnlinkedState(context.Background(), stateDir, deps.WaitingRowsRead)
		if err != nil {
			return err
		}
		if !hasLinked && deps.listChats == nil {
			return errors.New("session_not_paired")
		}
		dbPath := filepath.Join(stateDir, sessionDBName)
		if info, err := os.Lstat(dbPath); err != nil || !info.Mode().IsRegular() {
			return errors.New("session_not_paired")
		}
		container, err := openSessionContainer(dbPath)
		if err != nil {
			return fmt.Errorf("session_store_failed: %w", err)
		}
		defer func() {
			if cerr := closeContainer(container); cerr != nil && retErr == nil {
				retErr = cerr
			}
		}()
		if deps.listChats != nil {
			return deps.listChats(stateDir, container)
		}
		ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
		defer cancel()
		return runListChatsModeWith(ctx, container, stateDir, runLeaf, deps)
	}

	if *unlink {
		if _, err := os.Lstat(stateDir); errors.Is(err, os.ErrNotExist) {
			fmt.Println(`{"unlinked":true}`)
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
				if rerr := release(); rerr != nil {
					log.Printf("olympus-whatsapp-bridge: cleanup failed: %v", rerr)
					if retErr == nil {
						retErr = rerr
					}
				}
			}
		}()

		stateRoot, err := openHelperDirRoot(stateDir)
		if err != nil {
			return err
		}
		info, lerr := stateRoot.Lstat(sessionDBName)
		closeReadOnly(stateRoot)
		if lerr != nil && !errors.Is(lerr, os.ErrNotExist) {
			return fmt.Errorf("session_store_failed: %w", lerr)
		}

		var unlinkErr error
		if lerr == nil {
			if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
				return errors.New("session_store_failed")
			}
			dbPath := filepath.Join(stateDir, sessionDBName)
			container, err := openSessionContainer(dbPath)
			if err != nil {
				return fmt.Errorf("session_store_failed: %w", err)
			}
			if deps.unlink != nil {
				uerr := deps.unlink(stateDir, container)
				cerr := closeContainer(container)
				if uerr != nil {
					return uerr
				}
				return cerr
			}
			ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
			unlinkErr = runUnlinkModeWith(ctx, container, deps)
			cancel()
			if cerr := closeContainer(container); cerr != nil {
				if unlinkErr == nil {
					return cerr
				}
				return fmt.Errorf("%w: close session store: %v", unlinkErr, cerr)
			}
			if unlinkErr != nil && unlinkErr.Error() != "unlink_offline" {
				return unlinkErr
			}
		}
		if err := emptyWaitingStore(stateDir, deps.WaitingRowsRead); err != nil {
			return fmt.Errorf("empty_waiting_store: %w", err)
		}
		if err := clearHelperState(stateDir, true); err != nil {
			return err
		}
		if unlinkErr != nil {
			return unlinkErr
		}
		released = true
		if err := release(); err != nil {
			return err
		}
		fmt.Println(`{"unlinked":true}`)
		return nil
	}

	if *pairOnly {
		runLeaf, release, err := acquireBridgeRun(stateDir, deps.writeHook)
		if err != nil {
			return err
		}
		defer func() {
			if rerr := release(); rerr != nil {
				log.Printf("olympus-whatsapp-bridge: cleanup failed: %v", rerr)
				if retErr == nil {
					retErr = rerr
				}
			}
		}()
		if _, err := cleanupUnlinkedState(context.Background(), stateDir, deps.WaitingRowsRead); err != nil {
			return err
		}
		dbPath := filepath.Join(stateDir, sessionDBName)
		container, err := openSessionContainer(dbPath)
		if err != nil {
			return fmt.Errorf("opening session store %s: %w", dbPath, err)
		}
		defer func() {
			if cerr := closeContainer(container); cerr != nil && retErr == nil {
				retErr = cerr
			}
		}()
		if deps.pairOnly != nil {
			return deps.pairOnly(stateDir, container)
		}
		return runPairOnlyModeWith(stateDir, runLeaf, container, deps)
	}

	runLeaf, release, err := acquireBridgeRun(stateDir, deps.writeHook)
	if err != nil {
		return err
	}
	defer func() {
		if rerr := release(); rerr != nil {
			log.Printf("olympus-whatsapp-bridge: cleanup failed: %v", rerr)
			if retErr == nil {
				retErr = rerr
			}
		}
	}()

	hasLinked, err := cleanupUnlinkedState(context.Background(), stateDir, deps.WaitingRowsRead)
	if err != nil {
		return err
	}
	spoolDir := filepath.Join(stateDir, spoolDirName)
	dbPath := filepath.Join(stateDir, sessionDBName)
	if !hasLinked && deps.capture == nil {
		return errors.New("session_not_paired")
	}
	container, err := openSessionContainer(dbPath)
	if err != nil {
		return fmt.Errorf("opening session store %s: %w", dbPath, err)
	}
	defer func() {
		if cerr := closeContainer(container); cerr != nil && retErr == nil {
			retErr = cerr
		}
	}()
	if deps.capture != nil {
		return deps.capture(stateDir, spoolDir, allowed, container)
	}

	return startCapture(stateDir, spoolDir, runLeaf, allowed, container, deps)
}

// runPairOnlyModeWith is the --pair-only entry point: it builds a client whose
// logger can emit only the fixed unsupported-step indicators and runs the
// pairing flow under a signal-cancelled context, so SIGINT/SIGTERM end it as
// pairing_cancelled instead of leaving a half-open session.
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
	unsupported := make(chan string, 1)
	if deps.checkWAVersion != nil {
		deps.checkWAVersion(ctx)
	}
	client := deps.newClient(device, &pairingDiagnosticLogger{stateDir: stateDir, leaf: runLeaf, unsupported: unsupported, onWrite: deps.writeHook})
	keepHistoryForCapture(client, stateDir, runLeaf, deps.writeHook, nil, nil)
	return runPairOnly(ctx, client, container, stateDir, runLeaf, unsupported, deps.writeHook)
}

// openSessionContainer opens (and migrates) the upstream session store. It is
// split out so startup routing can be exercised without a live provider.
//
// Its warnings go to stderr: stdout carries --list-chats' JSON and the pairing
// events, and one store warning there (whatsmeow warns about duplicate group
// members while listing joined groups) made the chat list unreadable.
func openSessionContainer(dbPath string) (*sqlstore.Container, error) {
	return sqlstore.New(context.Background(), "sqlite3", "file:"+dbPath+"?_foreign_keys=on", stderrWarnLogger{w: os.Stderr, module: "Database"})
}

// stderrWarnLogger writes warnings and errors to w and drops everything quieter.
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
		var qr pairingQRState
		timer := time.NewTimer(time.Hour)
		timer.Stop()
		defer timer.Stop()
		var expires <-chan time.Time
		displayNext := func() error {
			code, lifetime, ok := qr.next()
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
		paired := false
		for !paired {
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
					qr.codes = append([]string(nil), event.Codes...)
					if err := displayNext(); err != nil {
						return err
					}
				case *events.RotateADVSecret:
					// The SDK owns crypto rotation. Replace only its opaque
					// token in the displayed/remaining codes; keep pairing open.
					if !qr.rotate(event.OldSecret, event.NewSecret) {
						return errors.New("qr_refresh_invalid")
					}
					writePairingStatusWith(stateDir, runLeaf, map[string]string{"status": "qr_refreshed", "step": "companion_reg_refresh"}, onWrite)
					if err := displayNext(); err != nil {
						return err
					}
				case *events.PairSuccess:
					paired = true
					// The phone now lists this device. Said at once, so Olympus can take the spent QR away and,
					// if a later step fails, unlink the device this run created (--unlink).
					emitPairingEvent(map[string]any{"event": "linked"})
				default:
					if code := pairingEventError(raw); code != "" {
						return errors.New(code)
					}
				}
			}
		}
	} else {
		if err := client.ConnectContext(ctx); err != nil && !errors.Is(err, whatsmeow.ErrAlreadyConnected) {
			return errors.New("connect_failed")
		}
	}

	// WhatsApp intentionally disconnects with 515 after fresh pairing. The
	// SDK's WaitForConnection returns false on that expected disconnect, before
	// its automatic reconnect can authenticate. Wait through that transition,
	// still requiring an authenticated live socket within the same deadline.
	if !waitForPairingAuthentication(ctx, func() bool { return client.IsConnected() && client.IsLoggedIn() }, 20*time.Second) {
		removePairOnlyQR(stateDir)
		select {
		case step := <-unsupported:
			return errors.New("unsupported_" + step)
		default:
		}
		return errors.New("authenticated_connection_not_confirmed")
	}
	persisted, err := container.GetFirstDevice(ctx)
	if err != nil || persisted == nil || !pairingReceiptReady(client.IsLoggedIn(), client.DeviceID(), persisted.ID) {
		removePairOnlyQR(stateDir)
		return errors.New("session_not_persisted")
	}
	client.Disconnect()
	removePairOnlyQR(stateDir)
	emitPairingEvent(map[string]any{
		"event":           "ready",
		"status":          "ready",
		"proof":           map[string]bool{"authenticated": true, "device_persisted": true},
		"capture_started": false,
	})
	return nil
}

func waitForPairingAuthentication(ctx context.Context, ready func() bool, timeout time.Duration) bool {
	deadline, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	tick := time.NewTicker(100 * time.Millisecond)
	defer tick.Stop()
	for {
		if deadline.Err() != nil {
			return false
		}
		if ready() {
			return true
		}
		select {
		case <-deadline.Done():
			return false
		case <-tick.C:
		}
	}
}

// The upstream convenience QR channel closes on RotateADVSecret in the pinned
// version. Consume public SDK events directly; all authentication and crypto
// remain in the SDK. This queue never carries message events or closes on a QR
// refresh, and overload refuses instead of dropping a consequential event.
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
	for index, code := range refreshed {
		if strings.Count(code, oldSecret) != 1 {
			return false
		}
		refreshed[index] = strings.Replace(code, oldSecret, newSecret, 1)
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

// Only these two fixed protocol indicators can leave the provider logger.
// Never format arbitrary provider messages, account IDs, keys or payloads.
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
	kind, ok := args[0].(string)
	if !ok || (kind != "companion_reg_refresh" && kind != "passkey_prologue_request") {
		return
	}
	// This contains a fixed protocol name only, never the notification body.
	writePairingStatusWith(l.stateDir, l.leaf, map[string]string{"status": "unsupported_link_step", "step": kind}, l.onWrite)
	emitPairingEvent(map[string]any{"event": "link_status", "status": "unsupported_link_step", "step": kind})
	select {
	case l.unsupported <- kind:
	default:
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
	var beforeRename func()
	if onWrite != nil {
		beforeRename = func() { onWrite("pairing_status") }
	}
	if err := writeFileAtomicInDir(stateDir, leaf, pairingStatusName, append(data, '\n'), beforeRename); err != nil {
		log.Printf("olympus-whatsapp-bridge: write pairing status: %v", err)
	}
}

func pairingReceiptReady(authenticated bool, currentID, persistedID *types.JID) bool {
	return authenticated && currentID != nil && persistedID != nil && currentID.String() == persistedID.String()
}

func emitPairingEvent(event map[string]any) {
	payload, err := json.Marshal(event)
	if err != nil {
		log.Printf("olympus-whatsapp-bridge: encode pairing event: %v", err)
		return
	}
	fmt.Println(string(payload))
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
			// A kind covers every chat of that kind, including new ones (#1075).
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

// chatCaptureAllowed decides a chat without asking WhatsApp anything: a group
// whose community membership would decide it is refused (captureAllowed with a
// lookup decides those during capture).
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

// startCapture runs the one 2.0 capture mode (--capture-approved). Earlier
// leaves have already been settled and runLeaf created by acquireBridgeRun.
// It refuses an unpaired store, enforces scope where each record is made (and
// for waiting media only while connected), uses manual history download so
// history has one road (Rules 1-3), publishes one name record per approved
// chat through the single name writer (13:18Z), and exits cleanly on signal,
// deps.stop, or a fatal session event.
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
	writer.leaf = runLeaf
	writer.now = deps.now
	writer.onWrite = deps.writeHook
	writer.status.leaf = runLeaf
	writer.status.now = deps.now
	writer.status.onWrite = deps.writeHook

	audioStore := newAudioMediaStore(stateDir, client)
	defer audioStore.close()
	audioStore.allow = allow
	audioStore.decideScope = newScopeDecider(allowed, communityLookup)
	audioStore.allowed = allowed
	audioStore.setLeaf(runLeaf)
	audioStore.floor.space = deps.space
	audioStore.floor.status = writer.status
	audioStore.floor.onWrite = deps.writeHook
	audioStore.floor.configureWaiting(deps.WaitingPageSize, deps.WaitingRowsRead)
	audioStore.setWriteHook(deps.writeHook)
	writer.floor = audioStore.floor

	cache := groupNamesFor(runCtx, client, stateDir)
	var initialChats []types.JID
	if cache != nil {
		cache.leaf = runLeaf
		cache.allow = allow
		cache.now = deps.now
		cache.onWrite = deps.writeHook
		cache.status = writer.status
		cache.publish = writer.enqueue
		initialChats = cache.knownChats()
	}

	if unrecognized, uerr := countUnrecognizedHelperFiles(stateDir); uerr != nil {
		log.Printf("olympus-whatsapp-bridge: count unrecognized helper files: %v", uerr)
		writer.status.recordError()
		writer.status.setUnrecognizedFiles(unrecognized)
	} else {
		writer.status.setUnrecognizedFiles(unrecognized)
	}

	audioStore.floor.onRoom = func() { audioStore.drainWaiting(runCtx, writer.enqueueWait) }
	watchDone := make(chan struct{})
	go func() {
		defer close(watchDone)
		audioStore.floor.watch(runCtx)
	}()
	go writer.run()

	wakeHistory := make(chan struct{}, 1)
	pokeHistory := func() {
		select {
		case wakeHistory <- struct{}{}:
		default:
		}
	}
	keepHistoryForCapture(client, stateDir, runLeaf, deps.writeHook, pokeHistory, writer.status.recordError)

	fatalEvents := make(chan string, 1)
	markReady := readinessPublisherWithLeaf(stateDir, runLeaf, client.IsLoggedIn, fatalEvents, deps.writeHook)
	startupNamesDone := make(chan struct{})
	var bg sync.WaitGroup
	client.AddEventHandler(func(evt any) {
		handleEventWithCapture(runCtx, client, audioStore, writer, fatalEvents, markReady, allowed, &bg, stateDir, runLeaf, deps.writeHook, pokeHistory, startupNamesDone, evt)
	})

	if err := connectWithBackoff(runCtx, client); err != nil {
		close(startupNamesDone)
		cancel()
		client.Disconnect()
		bg.Wait()
		<-watchDone
		writer.close()
		return err
	}
	log.Print(existingSessionConnectedLogLine())

	// Publish one name record per approved chat from the single name table
	// (13:18Z), then drain kept history and waiting media while connected.
	bg.Add(1)
	go func() {
		defer bg.Done()
		if cache != nil {
			cache.publishApprovedChats(initialChats)
		}
		close(startupNamesDone)
		drainKeptHistory(runCtx, client, audioStore, writer, allowed, stateDir)
		audioStore.drainWaiting(runCtx, writer.enqueueWait)
		if deps.stop != nil {
			select {
			case <-wakeHistory:
				drainKeptHistory(runCtx, client, audioStore, writer, allowed, stateDir)
			default:
			}
			return
		}
		for {
			select {
			case <-runCtx.Done():
				return
			case <-wakeHistory:
				drainKeptHistory(runCtx, client, audioStore, writer, allowed, stateDir)
			}
		}
	}()

	if deps.stop != nil {
		select {
		case <-deps.stop:
			bg.Wait()
			cancel()
			client.Disconnect()
			<-watchDone
			writer.close()
			return nil
		case reason := <-fatalEvents:
			cancel()
			client.Disconnect()
			bg.Wait()
			<-watchDone
			writer.close()
			return errors.New(reason)
		}
	}

	sig := make(chan os.Signal, 1)
	signal.Notify(sig, os.Interrupt, syscall.SIGTERM)
	defer signal.Stop(sig)
	select {
	case s := <-sig:
		log.Printf("olympus-whatsapp-bridge: received %v, shutting down", s)
		cancel()
		client.Disconnect()
		bg.Wait()
		<-watchDone
		writer.close()
		return nil
	case reason := <-fatalEvents:
		cancel()
		client.Disconnect()
		bg.Wait()
		<-watchDone
		writer.close()
		return errors.New(reason)
	}
}

// Readiness requires the library's authenticated session state, never just an
// open socket. The callback is invoked only for the Connected event.
func readinessPublisher(stateDir string, authenticated func() bool, fatalEvents chan string, onWrite func(string)) func() {
	return readinessPublisherWithLeaf(stateDir, "", authenticated, fatalEvents, onWrite)
}

func readinessPublisherWithLeaf(stateDir, leaf string, authenticated func() bool, fatalEvents chan string, onWrite func(string)) func() {
	var readyOnce sync.Once
	return func() {
		if !authenticated() {
			return
		}
		readyOnce.Do(func() {
			if err := writeReadinessReceiptWith(stateDir, leaf, onWrite); err != nil {
				reportFatal(fatalEvents, "could not publish capture readiness; check the private state directory")
			}
		})
	}
}

// nativeServiceReadiness is the startup-proof receipt read from the state dir.
// It carries process identity only: no phone number, JID, device keys, or any
// captured content may be added here.
type nativeServiceReadiness struct {
	Kind       string `json:"kind"`
	InstanceID string `json:"instance_id,omitempty"`
	PID        int    `json:"pid"`
	Paired     bool   `json:"paired"`
	Connected  bool   `json:"connected"`
}

func writeReadinessReceipt(stateDir string, instanceID string) error {
	payload, err := json.Marshal(nativeServiceReadiness{
		Kind:       whatsappCaptureReadinessKind,
		InstanceID: instanceID,
		PID:        os.Getpid(),
		Paired:     true,
		Connected:  true,
	})
	if err != nil {
		return fmt.Errorf("encoding readiness receipt: %w", err)
	}
	return writeFileAtomicInDir(stateDir, "", readinessName, append(payload, '\n'), nil)
}

func writeReadinessReceiptWith(stateDir, leaf string, onWrite func(string)) error {
	payload, err := json.Marshal(nativeServiceReadiness{
		Kind:      whatsappCaptureReadinessKind,
		PID:       os.Getpid(),
		Paired:    true,
		Connected: true,
	})
	if err != nil {
		return fmt.Errorf("encoding readiness receipt: %w", err)
	}
	var beforeRename func()
	if onWrite != nil {
		beforeRename = func() { onWrite("readiness") }
	}
	return writeFileAtomicInDir(stateDir, leaf, readinessName, append(payload, '\n'), beforeRename)
}

// resolveStateDir validates the handed-in helper folder. The 2.0 bridge has no
// fallback directory, refuses relative paths, and never opens a legacy home folder.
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
		if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
			return "", errors.New("state_dir_invalid")
		}
		return dir, nil
	} else if !errors.Is(err, os.ErrNotExist) {
		return "", fmt.Errorf("state_dir_unavailable: %w", err)
	}
	if !create {
		return dir, nil
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", err
	}
	return dir, nil
}

func connectWithBackoff(ctx context.Context, client providerClient) error {
	backoff := connectBackoffMin
	for {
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
		backoff *= 2
		if backoff > connectBackoffMax {
			backoff = connectBackoffMax
		}
	}
}

// --- Event handling ----------------------------------------------------------

// handleEvent routes one provider event. A non-nil allowed scope limits capture
// to those chats: messages AND reactions both arrive as *events.Message, and an
// out-of-scope one is dropped before any other work, including the audio
// download, so nothing about it reaches the spool or the media cache.
func handleEvent(ctx context.Context, client providerClient, audioStore *audioMediaStore, writer *spoolWriter, fatalEvents chan<- string, markReady func(), allowed map[string]struct{}, evt any) {
	handleEventWithCapture(ctx, client, audioStore, writer, fatalEvents, markReady, allowed, nil, "", "", nil, nil, nil, evt)
}

func handleEventWithCapture(ctx context.Context, client providerClient, audioStore *audioMediaStore, writer *spoolWriter, fatalEvents chan<- string, markReady func(), allowed map[string]struct{}, bg *sync.WaitGroup, stateDir, runLeaf string, onWrite func(string), wakeHistory func(), startupNamesDone <-chan struct{}, evt any) {
	switch v := evt.(type) {
	case *events.Message:
		if !captureAllowed(v.Info.Chat, allowed, communityLookupFor(ctx, client)) {
			return
		}
		if writer != nil {
			groupNamesFor(ctx, client, helperDirOf(writer.spoolDir))
		}
		if rec, ok := recordFromMessage(ctx, client, audioStore, v); ok {
			writer.enqueue(rec)
		}
	case *events.GroupInfo:
		if v.Name != nil && strings.TrimSpace(v.Name.Name) != "" && writer != nil {
			if cache := groupNamesFor(ctx, client, helperDirOf(writer.spoolDir)); cache != nil {
				cache.remember(v.JID, v.Name.Name)
			}
		}
	case *events.HistorySync:
		// Capture sets manual history download so whatsmeow never fires this
		// event in production (Rule 2); synthetic test events spool directly.
		if v.Data != nil && writer != nil {
			spoolHistorySyncWithCompletion(ctx, client, audioStore, writer, allowed, v.Data, nil)
		}
	case *events.Disconnected:
		writer.markConnected(false)
		log.Printf("olympus-whatsapp-bridge: disconnected; whatsmeow auto-reconnect will retry with backoff")
	case *events.Connected:
		writer.markConnected(true)
		log.Printf("olympus-whatsapp-bridge: connected")
		if writer != nil {
			if cache := groupNamesFor(ctx, client, helperDirOf(writer.spoolDir)); cache != nil {
				seed := func() {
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
					go func() {
						defer bg.Done()
						seed()
					}()
				} else {
					go seed()
				}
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
}

var groupNameRecordSeq atomic.Uint64

// newGroupNameRecord emits a standalone hand-over record whenever a group's
// subject is newly learned or changed, so the connector derives titles strictly
// from record bytes without reading group-names.json.
func newGroupNameRecord(chat types.JID, name string, now func() time.Time) spoolRecord {
	if now == nil {
		now = time.Now
	}
	ts := now().UTC()
	seq := groupNameRecordSeq.Add(1)
	return spoolRecord{
		RecordVersion: spoolRecordVersion,
		RecordKind:    recordKindChatName,
		ID:            fmt.Sprintf("group-name:%s:%d:%d", chat.String(), ts.UnixNano(), seq),
		ChatJID:       chat.String(),
		ChatName:      name,
		Timestamp:     ts.Format(time.RFC3339),
		SavedAt:       ts.Format(time.RFC3339Nano),
		MessageKind:   "system",
	}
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
	if ext == nil || ext.GetText() == "" {
		return
	}
	rec.PreviewTitle = sanitizePreviewField(ext.GetTitle(), previewTitleMaxBytes)
	rec.PreviewDescription = sanitizePreviewField(ext.GetDescription(), previewDescriptionMaxBytes)
	rec.PreviewURL = sanitizePreviewField(ext.GetMatchedText(), previewURLMaxBytes)
}

// applyReaction records who reacted to what. whatsmeow has no dedicated
// reaction event: the payload rides *events.Message, so the reactor is the
// envelope's sender (already on the record) and the reacted message is the
// ReactionMessage key. The daemon stays a dumb pipe — it counts nothing and
// keeps no state; the connector aggregates these lines over the whole spool.
func (rec *spoolRecord) applyReaction(reaction *waE2E.ReactionMessage) {
	if reaction == nil {
		return
	}
	key := reaction.GetKey()
	rec.ReactionTargetID = sanitizePreviewField(key.GetID(), reactionTargetIDMaxBytes)
	rec.ReactionTargetChatJID = sanitizePreviewField(key.GetRemoteJID(), reactionTargetChatJIDMaxBytes)
	// An empty ReactionMessage text IS the removal signal on the wire.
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
	var sanitized strings.Builder
	sanitized.Grow(min(len(value), maxBytes))
	bytesWritten := 0
	for _, r := range value {
		if unicode.IsControl(r) {
			continue
		}
		runeBytes := utf8.RuneLen(r)
		if runeBytes < 0 || bytesWritten+runeBytes > maxBytes {
			break
		}
		sanitized.WriteRune(r)
		bytesWritten += runeBytes
	}
	return strings.TrimSpace(sanitized.String())
}

func (rec *spoolRecord) applyAudioCapture(result audioCaptureResult) {
	rec.MediaMime = result.MediaMime
	rec.MediaDurationSeconds = result.MediaDurationSeconds
	rec.MediaSizeBytes = result.MediaSizeBytes
	rec.DownloadStatus = result.DownloadStatus
	rec.MediaPath = result.MediaPath
}

// classifyPayload returns the text of a text message, or an empty text plus a
// media_type note for non-text content. ok=false means protocol-only noise
// that should not be spooled at all.
func classifyPayload(msg *waE2E.Message) (text string, mediaType string, ok bool) {
	if msg == nil {
		return "", "", false
	}
	if t := msg.GetConversation(); t != "" {
		return t, "", true
	}
	if ext := msg.GetExtendedTextMessage(); ext != nil && ext.GetText() != "" {
		return ext.GetText(), "", true
	}
	// A photo, video or document carries the sender's caption, which is the
	// text of the message; it rides the media line as its text.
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
		// A document sent with a caption arrives wrapped; it used to be taken
		// for protocol noise and never reached the spool.
		return captionedDocument(msg).GetCaption(), "document", true
	case msg.GetStickerMessage() != nil:
		return "", "sticker", true
	case msg.GetContactMessage() != nil, msg.GetContactsArrayMessage() != nil:
		return "", "contact", true
	case msg.GetLocationMessage() != nil, msg.GetLiveLocationMessage() != nil:
		return "", "location", true
	case msg.GetPollCreationMessage() != nil,
		msg.GetPollCreationMessageV2() != nil,
		msg.GetPollCreationMessageV3() != nil:
		return "", "poll", true
	case msg.GetReactionMessage() != nil:
		return "", "reaction", true
	case msg.GetEventMessage() != nil:
		return "", "event", true
	}
	// Protocol machinery (key distribution, history sync notifications,
	// receipts): nothing a human said — keep it out of the spool.
	return "", "", false
}

type mentionResolver func(types.JID) string

func resolveMessageMentions(ctx context.Context, client providerClient, msg *waE2E.Message, text string) (string, map[string]string) {
	mentionedJIDs := mentionedJIDsFromMessage(msg)
	if len(mentionedJIDs) == 0 || text == "" {
		return text, nil
	}
	return resolveMentionsInText(text, mentionedJIDs, func(jid types.JID) string {
		return mentionDisplayName(ctx, client, jid)
	})
}

func mentionedJIDsFromMessage(msg *waE2E.Message) []string {
	return messageContextInfo(msg).GetMentionedJID()
}

// captionedDocument is the document inside the wrapper WhatsApp uses for a
// document sent with a caption, or nil.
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
		display := strings.TrimSpace(resolve(jid))
		if display == "" {
			continue
		}
		rawToken := "@" + jid.User
		displayToken := "@" + display
		if !strings.Contains(text, rawToken) {
			continue
		}
		replacements[jid.User] = display
		text = strings.ReplaceAll(text, rawToken, displayToken)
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
	jid, err := types.ParseJID(text)
	if err == nil {
		return jid, true
	}
	if !strings.Contains(text, "@") {
		return types.JID{User: text, Server: types.HiddenUserServer}, true
	}
	return types.JID{}, false
}

func mentionDisplayName(ctx context.Context, client providerClient, jid types.JID) string {
	if client == nil {
		return ""
	}
	if isOwnJID(client, jid) {
		return "you"
	}
	contactJID := jid
	if jid.Server == types.HiddenUserServer && client.LIDs() != nil {
		if pn, err := client.LIDs().GetPNForLID(ctx, jid); err == nil && pn.User != "" {
			contactJID = pn
		}
	}
	if contactJID.Server == types.DefaultUserServer && client.Contacts() != nil {
		contact, err := client.Contacts().GetContact(ctx, contactJID)
		if err == nil && contact.Found {
			return contactInfoDisplayName(contact)
		}
	}
	return ""
}

func isOwnJID(client providerClient, jid types.JID) bool {
	if client == nil || jid.User == "" {
		return false
	}
	if ownLID := client.OwnLID(); ownLID.User != "" && ownLID.User == jid.User && ownLID.Server == jid.Server {
		return true
	}
	ownPN := client.OwnPN()
	return ownPN.User != "" && ownPN.User == jid.User && ownPN.Server == jid.Server
}

func contactInfoDisplayName(contact types.ContactInfo) string {
	if contact.FullName != "" {
		return contact.FullName
	}
	if contact.PushName != "" {
		return contact.PushName
	}
	if contact.BusinessName != "" {
		return contact.BusinessName
	}
	return contact.FirstName
}

// --- Audio media capture -----------------------------------------------------

type audioMediaStore struct {
	helperDir  string
	dir        string
	relDir     []string
	leaf       string
	downloader mediaDownloader
	// The free-space floor and the downloads waiting for it, shared by every kind (media_waiting.go).
	floor       *mediaFloor
	allow       scopeGate
	decideScope scopeDecider
	allowed     map[string]struct{}
	onWrite     func(string)
	// Pictures and videos are saved beside the voice notes inside the hand-over,
	// each kind in its own folder (nil: that kind keeps metadata only).
	images *audioMediaStore
	video  *audioMediaStore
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
	store.leaf = leaf
	if store.floor != nil {
		store.floor.mu.Lock()
		store.floor.leaf = leaf
		store.floor.mu.Unlock()
	}
	if store.images != nil {
		store.images.leaf = leaf
	}
	if store.video != nil {
		store.video.leaf = leaf
	}
}

func (store *audioMediaStore) setWriteHook(fn func(string)) {
	if store == nil {
		return
	}
	store.onWrite = fn
	if store.images != nil {
		store.images.onWrite = fn
	}
	if store.video != nil {
		store.video.onWrite = fn
	}
}

// capturableMedia is what a voice note, a picture and a video share: the
// means to download it, and what the message says of its bytes.
type capturableMedia interface {
	whatsmeow.DownloadableMessage
	GetMimetype() string
	GetFileLength() uint64
	GetMediaKeyTimestamp() int64
}

type audioCaptureResult struct {
	MediaPath            string
	MediaMime            string
	MediaDurationSeconds uint32
	MediaSizeBytes       int64
	DownloadStatus       string
}

func newAudioMediaStore(stateDir string, downloader mediaDownloader) *audioMediaStore {
	floor := newMediaFloor(stateDir)
	mediaRoot := filepath.Join(stateDir, spoolDirName, "media")
	return &audioMediaStore{
		helperDir:  stateDir,
		dir:        filepath.Join(mediaRoot, "audio"),
		relDir:     []string{spoolDirName, "media", "audio"},
		downloader: downloader,
		floor:      floor,
		images:     &audioMediaStore{helperDir: stateDir, dir: filepath.Join(mediaRoot, "images"), relDir: []string{spoolDirName, "media", "images"}, downloader: downloader, floor: floor},
		video:      &audioMediaStore{helperDir: stateDir, dir: filepath.Join(mediaRoot, "video"), relDir: []string{spoolDirName, "media", "video"}, downloader: downloader, floor: floor},
	}
}

func (store *audioMediaStore) capture(ctx context.Context, chatJID string, messageID string, audio *waE2E.AudioMessage) audioCaptureResult {
	return store.captureMedia(ctx, chatJID, messageID, audio, audio.GetSeconds())
}

// captureMedia saves one piece of media into the hand-over, whatever its size,
// and says what happened in the record's download status; keys never leave the
// helper. Below the free-space floor the media waits (media_waiting.go).
// A store that is not there keeps metadata only.
func (store *audioMediaStore) captureMedia(ctx context.Context, chatJID string, messageID string, media capturableMedia, seconds uint32) audioCaptureResult {
	result := audioCaptureResult{
		MediaMime:            media.GetMimetype(),
		MediaDurationSeconds: seconds,
		MediaSizeBytes:       int64(media.GetFileLength()),
	}
	if store == nil || store.downloader == nil {
		result.DownloadStatus = "failed:not_configured"
		return result
	}
	// Streamed into a temp (media_files.go): never held in memory, however large.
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
	result.MediaSizeBytes = size
	result.MediaPath = path
	result.DownloadStatus = "ok"
	return result
}

// mediaFileStem is the readable message id plus a hash of the normalized chat
// JID and the raw id, so the same id in two chats (or two ids that sanitize
// alike) never share a file.
func mediaFileStem(chatJID string, messageID string) string {
	sum := sha256.Sum256([]byte(normalizeChatJID(chatJID) + "\x00" + messageID))
	readable := safeMediaFileStem(messageID)
	if len(readable) > audioMediaReadableStemMax {
		readable = readable[:audioMediaReadableStemMax]
	}
	return readable + "-" + hex.EncodeToString(sum[:8])
}

// normalizeChatJID matches the TypeScript side's normalizeWhatsAppJid: trimmed,
// lower-case, device suffix dropped.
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
	case strings.Contains(text, "no url") || strings.Contains(text, "url"):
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
		switch {
		case r >= 'a' && r <= 'z',
			r >= 'A' && r <= 'Z',
			r >= '0' && r <= '9',
			r == '-', r == '_', r == '.':
			b.WriteRune(r)
		default:
			b.WriteByte('_')
		}
	}
	if b.Len() == 0 {
		return "message"
	}
	return b.String()
}

func extensionFromMime(mediaMime string) string {
	mediaType, _, err := mime.ParseMediaType(mediaMime)
	if err != nil || mediaType == "" {
		mediaType = mediaMime
	}
	switch strings.ToLower(mediaType) {
	case "audio/ogg":
		return ".ogg"
	case "audio/opus":
		return ".opus"
	case "audio/mpeg", "audio/mp3":
		return ".mp3"
	case "audio/mp4", "audio/x-m4a":
		return ".m4a"
	case "audio/aac":
		return ".aac"
	case "audio/wav", "audio/x-wav":
		return ".wav"
	case "audio/webm":
		return ".webm"
	}
	if extensions, err := mime.ExtensionsByType(mediaType); err == nil && len(extensions) > 0 {
		return extensions[0]
	}
	return ".bin"
}

// chatDisplayName resolves a human name for direct chats from the local
// contact store (an offline read) and for group chats from the cached joined-
// group / GroupInfo map (populated on connect and persisted to
// spool/group-names.json). Falls back to empty string when unavailable.
func chatDisplayName(ctx context.Context, client providerClient, chat types.JID) string {
	if client == nil {
		return ""
	}
	if chat.Server == types.GroupServer {
		if cache := groupNamesFor(ctx, client, ""); cache != nil {
			return cache.nameFor(chat)
		}
		return ""
	}
	return chatDisplayNameFromStores(ctx, client.Contacts(), client.LIDs(), chat)
}

type contactLookup interface {
	GetContact(ctx context.Context, user types.JID) (types.ContactInfo, error)
}

type lidLookup interface {
	GetPNForLID(ctx context.Context, lid types.JID) (types.JID, error)
}

func chatDisplayNameFromStores(ctx context.Context, contacts contactLookup, lids lidLookup, chat types.JID) string {
	if contacts == nil {
		return ""
	}
	switch chat.Server {
	case types.DefaultUserServer:
		return contactDisplayName(ctx, contacts, chat)
	case types.HiddenUserServer:
		if lids == nil {
			return ""
		}
		pn, err := lids.GetPNForLID(ctx, chat)
		if err != nil || pn.IsEmpty() {
			return ""
		}
		return contactDisplayName(ctx, contacts, pn)
	default:
		return ""
	}
}

// senderSavedName is the sender's name as saved in the phone's contacts (an
// offline read of the contact store), or "" when it is not saved.
func senderSavedName(ctx context.Context, client providerClient, sender types.JID) string {
	if client == nil {
		return ""
	}
	return savedNameFromStores(ctx, client.Contacts(), client.LIDs(), sender)
}

func savedNameFromStores(ctx context.Context, contacts contactLookup, lids lidLookup, sender types.JID) string {
	if contacts == nil {
		return ""
	}
	jid := sender.ToNonAD()
	if jid.Server == types.HiddenUserServer {
		if lids == nil {
			return ""
		}
		pn, err := lids.GetPNForLID(ctx, jid)
		if err != nil || pn.IsEmpty() {
			return ""
		}
		jid = pn
	}
	if jid.Server != types.DefaultUserServer {
		return ""
	}
	contact, err := contacts.GetContact(ctx, jid)
	if err != nil {
		log.Printf("olympus-whatsapp-bridge: lookup sender contact: %v", err)
		return ""
	}
	if !contact.Found {
		return ""
	}
	return sanitizePreviewField(contact.FullName, senderContactNameMaxBytes)
}

func contactDisplayName(ctx context.Context, contacts contactLookup, jid types.JID) string {
	contact, err := contacts.GetContact(ctx, jid)
	if err != nil {
		log.Printf("olympus-whatsapp-bridge: lookup contact display name: %v", err)
		return ""
	}
	if !contact.Found {
		return ""
	}
	return contactInfoDisplayName(contact)
}

// --- Spool writer --------------------------------------------------------------

// helperDirOf returns the helper state folder holding spoolDir when spoolDir is
// named "spool", or spoolDir itself for standalone test directories.
func helperDirOf(spoolDir string) string {
	clean := filepath.Clean(spoolDir)
	if filepath.Base(clean) == spoolDirName {
		return filepath.Dir(clean)
	}
	return clean
}

// spoolSeqPath is the one counter path in the state folder root (Rule 7).
func spoolSeqPath(stateDir string) string {
	return filepath.Join(stateDir, spoolSeqName)
}

// readSpoolSeqStrict reads spool-seq strictly (13:18Z and Rule 5): a file that
// cannot be read or parsed stops the bridge. Only an absent file (os.ErrNotExist)
// is seeded from the highest issued batch number currently in spool/.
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
		if errors.Is(oerr, os.ErrNotExist) {
			return 0, nil
		}
		return 0, oerr
	}
	defer closeReadOnly(spoolRoot)
	var maxSeq uint64
	err = forEachRootDirName(spoolRoot, func(name string) error {
		if len(name) != 26 || !strings.HasSuffix(name, ".jsonl") {
			return nil
		}
		n, perr := strconv.ParseUint(name[:20], 10, 64)
		if perr == nil && n > maxSeq {
			maxSeq = n
		}
		return nil
	})
	return maxSeq, err
}

func readSpoolSeq(path string) uint64 {
	n, err := readSpoolSeqStrict(filepath.Dir(path))
	if err != nil {
		return 0
	}
	return n
}

// spoolWriter serializes all hand-over writes through one goroutine. Each batch
// is built inside the run's leaf as one directory (building/<id>/) holding its
// records.jsonl, media files, and optional completion.json, marked ready by
// one rename (ready/<id>/), and published by publishReadyBatch. Scope is
// checked only where a record is made.
type spoolWriter struct {
	spoolDir     string
	leaf         string
	leafBatchSeq uint64
	floor        *mediaFloor
	records      chan spoolRecord
	done         chan struct{}
	compMu       sync.Mutex
	compCh       chan struct{}
	status       *captureStatus
	now          func() time.Time
	onWrite      func(string)
}

func newSpoolWriter(spoolDir string) *spoolWriter {
	return &spoolWriter{
		spoolDir: spoolDir,
		records:  make(chan spoolRecord, spoolQueueSize),
		done:     make(chan struct{}),
		compCh:   make(chan struct{}),
		status:   newCaptureStatus(spoolDir),
		now:      time.Now,
	}
}

func (w *spoolWriter) notifyCompletion() {
	if w == nil {
		return
	}
	w.compMu.Lock()
	close(w.compCh)
	w.compCh = make(chan struct{})
	w.compMu.Unlock()
}

func (w *spoolWriter) waitCompletion(ctx context.Context) bool {
	if w == nil {
		return false
	}
	w.compMu.Lock()
	ch := w.compCh
	w.compMu.Unlock()
	select {
	case <-ch:
		return true
	case <-w.done:
		return false
	case <-ctx.Done():
		return false
	}
}

func (w *spoolWriter) removeStagedMedia(leaf, mediaPath string) {
	if w == nil || leaf == "" || mediaPath == "" {
		return
	}
	rel, ok := leafMediaRel(mediaPath)
	if !ok {
		return
	}
	if err := removeBridgeOwned(helperDirOf(w.spoolDir), removeFileInLeaf, spoolTmpRel, leaf, rel); err != nil {
		log.Printf("olympus-whatsapp-bridge: remove dropped staged media %s: %v", mediaPath, err)
	}
}

func (w *spoolWriter) enqueue(rec spoolRecord) {
	select {
	case w.records <- rec:
	default:
		// Queue full means the disk has been failing writes for thousands of
		// messages; losing this line is the lesser evil vs. blocking the
		// whatsmeow event loop. The loss is counted in the capture status
		// receipt, which Olympus reports, not only logged.
		w.removeStagedMedia(w.leaf, rec.MediaPath)
		w.status.recordDrop()
		log.Print("olympus-whatsapp-bridge: spool queue full, dropping one message")
	}
}

func (w *spoolWriter) run() {
	defer close(w.done)
	stopStatus := make(chan struct{})
	statusDone := make(chan struct{})
	go func() {
		defer close(statusDone)
		w.status.run(stopStatus)
	}()
	defer func() {
		close(stopStatus)
		<-statusDone
	}()
	for rec := range w.records {
		batch := []spoolRecord{rec}
	drain:
		for len(batch) < spoolQueueSize {
			select {
			case more, open := <-w.records:
				if !open {
					break drain
				}
				batch = append(batch, more)
			default:
				break drain
			}
		}
		if err := w.writeBatch(batch); err != nil {
			// A spool that cannot be written means capture is silently dead.
			// Exit loudly; systemd restarts us and offline sync re-delivers.
			log.Fatalf("olympus-whatsapp-bridge: spool write failed: %v", err)
		}
	}
}

// markConnected records whether the session is connected, for the capture
// status receipt.
func (w *spoolWriter) markConnected(connected bool) {
	if w == nil {
		return
	}
	w.status.setConnected(connected)
}

func (w *spoolWriter) close() {
	close(w.records)
	<-w.done
}

// settleEarlierLeaves settles and removes every earlier tagged leaf (and reaps
// any unfinished/stranded empty generated leaf, Rule 7) under spool/.tmp/
// before a run creates its own leaf. It moves staged history notifications,
// publishes each ready batch directory in order (including applying its
// completion.json), and removes each leaf tree whole.
func settleEarlierLeaves(stateDir string, onWrite func(string)) error {
	if err := forEachTaggedLeafAt(stateDir, spoolTmpRel, onWrite, func(oldLeaf string) error {
		if err := moveStagedHistoryFromLeaf(stateDir, oldLeaf); err != nil {
			return err
		}
		if err := settleReadyBatchesInLeaf(stateDir, oldLeaf, onWrite); err != nil {
			return err
		}
		return removeBridgeOwnedAt(stateDir, removeLeafTree, spoolTmpRel, oldLeaf, nil, onWrite)
	}); err != nil {
		return err
	}
	return reapUnfinishedHistoryLeaves(stateDir, onWrite)
}

func reapUnfinishedHistoryLeaves(stateDir string, onWrite func(string)) error {
	parent, err := openTaggedParent(stateDir, historyPendingRel...)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	var unfinished []string
	err = forEachRootDirName(parent, func(name string) error {
		if name == bridgeDirTagName || !isHex32(name) || len(unfinished) >= dirScanPageSize {
			return nil
		}
		state, serr := leafDirState(parent, name)
		if serr != nil {
			return serr
		}
		if state == dirUnfinishedMake {
			unfinished = append(unfinished, name)
		}
		return nil
	})
	closeReadOnly(parent)
	if err != nil {
		return err
	}
	for _, leaf := range unfinished {
		if err := removeBridgeOwnedAt(stateDir, removeUnfinishedLeaf, historyPendingRel, leaf, nil, onWrite); err != nil {
			return err
		}
	}
	return nil
}

func settleReadyBatchesInLeaf(stateDir, oldLeaf string, onWrite func(string)) error {
	for {
		leafRoot, err := openTaggedLeaf(stateDir, spoolTmpRel, oldLeaf)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				return nil
			}
			return err
		}
		readyRoot, err := openNoFollowDir(leafRoot, "ready")
		closeReadOnly(leafRoot)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				return nil
			}
			return err
		}
		var nextBatch string
		err = forEachRootDirName(readyRoot, func(name string) error {
			info, lerr := readyRoot.Lstat(name)
			if lerr != nil {
				if errors.Is(lerr, os.ErrNotExist) {
					return nil
				}
				return lerr
			}
			if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
				return nil
			}
			if nextBatch == "" || name < nextBatch {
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

func readBatchCompletion(batchRoot *os.Root) (batchCompletion, error) {
	var comp batchCompletion
	raw, err := batchRoot.ReadFile(completionFileName)
	if errors.Is(err, os.ErrNotExist) {
		return comp, nil
	}
	if err != nil {
		return comp, err
	}
	if err := json.Unmarshal(raw, &comp); err != nil {
		return comp, fmt.Errorf("decoding %s: %w", completionFileName, err)
	}
	return comp, nil
}

func applyBatchCompletion(stateDir string, floor *mediaFloor, comp batchCompletion) error {
	for _, row := range comp.WaitingRows {
		if err := deleteWaitingRowAt(stateDir, floor, row); err != nil {
			return err
		}
	}
	for _, hf := range comp.HistoryFiles {
		if err := removeBridgeOwned(stateDir, removeFileInLeaf, historyPendingRel, hf.Leaf, []string{hf.Name}); err != nil {
			return err
		}
	}
	return nil
}

// publishReadyBatch is the single publisher of a ready batch directory
// spool/.tmp/<leaf>/ready/<batchID>/ (Ruling 1, Seventh Step Rule 1): link
// each media file into spool/media/, move records.jsonl into spool/<seq>.jsonl,
// apply completion.json (retiring waiting rows and kept history notifications),
// and remove the ready batch directory last.
func publishReadyBatch(stateDir, leaf, batchID string, onWrite func(string)) error {
	return publishReadyBatchWithFloor(stateDir, leaf, batchID, nil, onWrite)
}

func publishReadyBatchWithFloor(stateDir, leaf, batchID string, floor *mediaFloor, onWrite func(string)) error {
	leafRoot, err := openTaggedLeaf(stateDir, spoolTmpRel, leaf)
	if err != nil {
		return err
	}
	readyRoot, err := openNoFollowDir(leafRoot, "ready")
	closeReadOnly(leafRoot)
	if err != nil {
		return err
	}
	batchRoot, err := openNoFollowDir(readyRoot, batchID)
	closeReadOnly(readyRoot)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	comp, cerr := readBatchCompletion(batchRoot)
	if cerr != nil {
		closeReadOnly(batchRoot)
		return cerr
	}
	recInfo, rerr := batchRoot.Lstat("records.jsonl")
	closeReadOnly(batchRoot)
	if rerr != nil && !errors.Is(rerr, os.ErrNotExist) {
		return rerr
	}
	if rerr == nil {
		if recInfo.Mode()&os.ModeSymlink != 0 || !recInfo.Mode().IsRegular() {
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

		seqPath := spoolSeqPath(stateDir)
		curSeq, err := readSpoolSeqStrict(stateDir)
		if err != nil {
			return err
		}
		next := curSeq + 1
		for {
			finalBase := fmt.Sprintf("%020d.jsonl", next)
			if _, statErr := spoolRoot.Lstat(finalBase); errors.Is(statErr, os.ErrNotExist) {
				break
			} else if statErr != nil {
				return statErr
			}
			next++
		}
		var beforeSeqRename func()
		if onWrite != nil {
			beforeSeqRename = func() { onWrite("spool_seq") }
		}
		if err := writeFileAtomicInDir(stateDir, leaf, spoolSeqName, []byte(fmt.Sprintf("%d\n", next)), beforeSeqRename); err != nil {
			return fmt.Errorf("persisting spool sequence %s: %w", seqPath, err)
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
	if err := applyBatchCompletion(stateDir, floor, comp); err != nil {
		return err
	}
	return removeBridgeOwned(stateDir, removeDirInLeaf, spoolTmpRel, leaf, []string{"ready", batchID})
}

func (w *spoolWriter) writeBatch(batch []spoolRecord) (retErr error) {
	if len(batch) == 0 {
		return nil
	}
	clock := w.now
	if clock == nil {
		clock = time.Now
	}
	nowStr := clock().UTC().Format(time.RFC3339Nano)
	prepared := make([]spoolRecord, len(batch))
	var comp batchCompletion
	for i, rec := range batch {
		if rec.SavedAt == "" {
			rec.SavedAt = nowStr
		}
		if rec.retireWaiting != nil {
			comp.WaitingRows = append(comp.WaitingRows, *rec.retireWaiting)
		}
		if rec.retireHistory != nil {
			comp.HistoryFiles = append(comp.HistoryFiles, *rec.retireHistory)
		}
		prepared[i] = rec
	}

	helperDir := helperDirOf(w.spoolDir)
	tmpParent, err := ensureTaggedParent(helperDir, spoolDirName, spoolTmpDirName)
	if err != nil {
		return fmt.Errorf("preparing spool dir %s: %w", w.spoolDir, err)
	}
	closeReadOnly(tmpParent)

	useLeaf := w.leaf
	if useLeaf == "" {
		useLeaf, err = createTaggedLeaf(helperDir, spoolTmpRel)
		if err != nil {
			return err
		}
		defer func() {
			if cerr := removeBridgeOwned(helperDir, removeLeafTree, spoolTmpRel, useLeaf, nil); cerr != nil && retErr == nil {
				retErr = cerr
			}
		}()
	}
	leafRoot, err := openTaggedLeaf(helperDir, spoolTmpRel, useLeaf)
	if err != nil {
		return err
	}
	defer closeReadOnly(leafRoot)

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

	recFile, err := buildDir.OpenFile("records.jsonl", os.O_RDWR|os.O_CREATE|os.O_EXCL|noFollowFlag, 0o600)
	if err != nil {
		return fmt.Errorf("creating batch records in %s: %w", w.spoolDir, err)
	}
	if err := recFile.Chmod(0o600); err != nil {
		return errors.Join(err, recFile.Close())
	}
	for i, rec := range prepared {
		line, err := json.Marshal(rec)
		if err != nil {
			return errors.Join(fmt.Errorf("encoding spool record: %w", err), recFile.Close())
		}
		if w.onWrite != nil && i == len(prepared)-1 && len(line) > 2 {
			half := len(line) / 2
			if _, err := recFile.Write(line[:half]); err != nil {
				return errors.Join(fmt.Errorf("writing batch records %s: %w", batchID, err), recFile.Close())
			}
			w.onWrite("batch_temp_before_sync")
			if _, err := recFile.Write(append(line[half:], '\n')); err != nil {
				return errors.Join(fmt.Errorf("writing batch records %s: %w", batchID, err), recFile.Close())
			}
			continue
		}
		if _, err := recFile.Write(append(line, '\n')); err != nil {
			return errors.Join(fmt.Errorf("writing batch records %s: %w", batchID, err), recFile.Close())
		}
	}
	if err := recFile.Sync(); err != nil {
		return errors.Join(fmt.Errorf("fsync batch %s: %w", batchID, err), recFile.Close())
	}
	if err := recFile.Close(); err != nil {
		return fmt.Errorf("closing batch %s: %w", batchID, err)
	}
	hasCompletion := len(comp.WaitingRows) > 0 || len(comp.HistoryFiles) > 0
	if hasCompletion {
		compBytes, err := json.Marshal(comp)
		if err != nil {
			return fmt.Errorf("encoding batch completion %s: %w", batchID, err)
		}
		if err := writePrivateFile(buildDir, completionFileName, append(compBytes, '\n')); err != nil {
			return fmt.Errorf("writing batch completion %s: %w", batchID, err)
		}
	}
	if err := syncDir(filepath.Join(helperDir, spoolDirName, spoolTmpDirName, useLeaf, "building", batchID)); err != nil {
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
	if err := syncDir(filepath.Join(helperDir, spoolDirName, spoolTmpDirName, useLeaf, "ready")); err != nil {
		return err
	}
	if w.onWrite != nil {
		w.onWrite("batch_temp_after_sync")
	}
	if err := publishReadyBatchWithFloor(helperDir, useLeaf, batchID, w.floor, w.onWrite); err != nil {
		return err
	}
	if hasCompletion {
		w.notifyCompletion()
	}
	return nil
}

// --- Pairing QR ---------------------------------------------------------------

func writeQRPNG(code string, stateDir string) (string, error) {
	return writeQRPNGWith(code, stateDir, "", nil)
}

func writeQRPNGWith(code string, stateDir, leaf string, onWrite func(string)) (string, error) {
	encoded, err := qr.Encode(code, qr.L)
	if err != nil {
		return "", err
	}
	var beforeRename func()
	if onWrite != nil {
		beforeRename = func() { onWrite("pairing_qr") }
	}
	if err := writeFileAtomicInDir(stateDir, leaf, qrPNGFileName, encoded.PNG(), beforeRename); err != nil {
		return "", err
	}
	return filepath.Join(stateDir, qrPNGFileName), nil
}

func removePairOnlyQR(stateDir string) {
	if err := removeBridgeOwned(stateDir, removeRootStateFile, nil, "", []string{qrPNGFileName}); err != nil {
		log.Print("olympus-whatsapp-bridge: could not remove pairing QR")
	}
}

// runUnlinkMode is the --unlink entry point: it logs the linked device out of
// WhatsApp, which removes it from the phone's linked devices and clears the
// session store. When WhatsApp cannot be reached it still forgets the device
// here and says unlink_offline, so the owner knows the phone entry remains.
func runUnlinkMode(ctx context.Context, container *sqlstore.Container) error {
	return runUnlinkModeWith(ctx, container, defaultBridgeDeps())
}

func runUnlinkModeWith(ctx context.Context, container *sqlstore.Container, deps bridgeDeps) error {
	device, err := container.GetFirstDevice(ctx)
	if err != nil {
		return errors.New("session_store_failed")
	}
	if device == nil || device.ID == nil {
		return nil
	}
	client := deps.newClient(device, waLog.Noop)
	client.SetManualHistorySyncDownload(true)
	defer client.Disconnect()
	if err := client.ConnectContext(ctx); err == nil &&
		waitForPairingAuthentication(ctx, func() bool { return client.IsConnected() && client.IsLoggedIn() }, 20*time.Second) {
		if err := client.Logout(ctx); err == nil {
			return nil
		}
	}
	// A fresh deadline: a connect or logout that used up ctx must not also keep the local session.
	cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
	defer cancel()
	if err := device.Delete(cleanup); err != nil {
		return errors.New("session_store_failed")
	}
	return errors.New("unlink_offline")
}
