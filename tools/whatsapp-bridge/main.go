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
	"syscall"
	"time"
	"unicode"
	"unicode/utf8"

	_ "github.com/mattn/go-sqlite3"
	"github.com/mdp/qrterminal/v3"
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
	allowedChatsEnv = "OLYMPUS_WHATSAPP_ALLOWED_CHAT_JIDS"
	pairTTYQREnv    = "OLYMPUS_WHATSAPP_PAIR_TTY_QR"
	stateDirEnv     = "OLYMPUS_WHATSAPP_STATE_DIR"
	qrStdoutEnv     = "OLYMPUS_WHATSAPP_QR_STDOUT"
	// nativeCaptureEnv is the ONLY switch that turns this daemon into a
	// managed native capture service. The service instance nonce below is
	// inherited by ordinary pairing runs too, so the nonce alone must never
	// decide the mode.
	nativeCaptureEnv = "OLYMPUS_WHATSAPP_NATIVE_CAPTURE"
	instanceIDEnv    = "OLYMPUS_NATIVE_SERVICE_INSTANCE_ID"

	defaultStateRel = ".local/share/olympus/whatsapp-live"
	spoolDirName    = "spool"
	spoolSeqName    = "spool-seq"
	qrFileName      = "qr.txt"
	qrPNGFileName   = "qr.png"
	sessionDBName   = "session.db"
	readinessName   = "native-service-readiness.json"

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

// nativeCaptureConfig is the resolved startup mode. Native capture is active
// only when OLYMPUS_WHATSAPP_NATIVE_CAPTURE is explicitly truthy; a service
// instance nonce is REQUIRED in that mode and ignored otherwise.
type nativeCaptureConfig struct {
	Active     bool
	InstanceID string
}

// readNativeCaptureConfig decides the startup mode before any state-directory,
// session-store, or network work happens. An instance nonce on its own never
// activates native capture: ordinary service or manual runs can inherit a
// source worker's nonce, and hijacking them out of QR pairing would strand a
// fresh install with no way to pair.
func readNativeCaptureConfig() (nativeCaptureConfig, error) {
	switch strings.ToLower(strings.TrimSpace(os.Getenv(nativeCaptureEnv))) {
	case "", "0", "false", "no", "off":
		return nativeCaptureConfig{}, nil
	case "1", "true", "yes", "on":
	default:
		return nativeCaptureConfig{}, fmt.Errorf("%s must explicitly select true or false", nativeCaptureEnv)
	}
	instanceID := os.Getenv(instanceIDEnv)
	if !isCanonicalLowerUUID(instanceID) {
		// Never echo the value: the nonce is an operator-supplied instance
		// identity and logging it back is how it leaks into journals.
		return nativeCaptureConfig{}, fmt.Errorf(
			"%s=true requires a canonical lower-case UUID in %s",
			nativeCaptureEnv, instanceIDEnv,
		)
	}
	return nativeCaptureConfig{Active: true, InstanceID: instanceID}, nil
}

// isCanonicalLowerUUID accepts exactly the 8-4-4-4-12 hex form with lower-case
// hex digits and no surrounding whitespace. Uppercase, braces, or a missing
// version nibble would let two spellings of one nonce disagree with the
// service's registration, so they are refused instead of normalized.
func isCanonicalLowerUUID(value string) bool {
	if len(value) != 36 {
		return false
	}
	for i := 0; i < len(value); i++ {
		c := value[i]
		if i == 8 || i == 13 || i == 18 || i == 23 {
			if c != '-' {
				return false
			}
			continue
		}
		if !(c >= '0' && c <= '9' || c >= 'a' && c <= 'f') {
			return false
		}
	}
	return true
}

// spoolRecord is the wire format of one spool line. Field names are a contract
// with v2/connectors/whatsapp/ — fields are added, never renamed or removed.
type spoolRecord struct {
	// Schema version of this record. Absent on older spools (v1); 2 adds
	// sender/chat alt ids with provenance, quote id + author ids (never text),
	// forward flag + channel, and edit records.
	RecordVersion   int    `json:"record_version,omitempty"`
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

// bridgeDeps are the entry points run dispatches to. main wires the real ones;
// tests substitute recorders so flag handling is provable without a provider
// connection.
type bridgeDeps struct {
	listChats func(stateDir string, container *sqlstore.Container) error
	unlink    func(stateDir string, container *sqlstore.Container) error
	pairOnly  func(stateDir string, container *sqlstore.Container) error
	native    func(stateDir, spoolDir string, native nativeCaptureConfig, allowed map[string]struct{}, container *sqlstore.Container) (*whatsmeow.Client, *spoolWriter, chan string, error)
	manual    func(stateDir, spoolDir string, allowed map[string]struct{}, container *sqlstore.Container) (*whatsmeow.Client, *spoolWriter, chan string)
	wait      func(client *whatsmeow.Client, writer *spoolWriter, fatalEvents chan string)
}

func defaultBridgeDeps() bridgeDeps {
	return bridgeDeps{
		pairOnly: runPairOnlyMode,
		unlink: func(stateDir string, container *sqlstore.Container) error {
			ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
			defer cancel()
			if err := runUnlinkMode(ctx, container); err != nil {
				return err
			}
			_ = container.Close()
			clearHelperState(stateDir)
			fmt.Println(`{"unlinked":true}`)
			return nil
		},
		listChats: func(stateDir string, container *sqlstore.Container) error {
			ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
			defer cancel()
			return runListChatsMode(ctx, container, stateDir)
		},
		native: func(stateDir, spoolDir string, native nativeCaptureConfig, allowed map[string]struct{}, container *sqlstore.Container) (*whatsmeow.Client, *spoolWriter, chan string, error) {
			return startNativeCapture(stateDir, spoolDir, native, allowed, container, newWhatsmeowClient)
		},
		manual: startManualPairing,
		wait:   runUntilExit,
	}
}

// run parses the command line and starts exactly one mode:
//
//	--pair-only         pair or verify the linked device, then exit; never captures
//	--unlink            log the linked device out of WhatsApp and forget it; never captures
//	--capture-approved  capture, but only for the chats named in the approved scope
//	(no flags)          historic manual/native capture of every chat
//
// A failed scope load is returned before any state directory, session store, or
// provider is touched.
func run(args []string, deps bridgeDeps) error {
	flags := flag.NewFlagSet("olympus-whatsapp-bridge", flag.ContinueOnError)
	listChats := flags.Bool("list-chats", false, "list contact and joined-group metadata from an already linked account; never captures messages")
	pairOnly := flags.Bool("pair-only", false, "pair or verify the linked device, then exit without capturing messages")
	captureApproved := flags.Bool("capture-approved", false, "require and enforce an explicitly approved chat scope")
	unlink := flags.Bool("unlink", false, "log the linked device out of WhatsApp, removing it from the phone's linked devices, and forget it here")
	if err := flags.Parse(args); err != nil {
		return err
	}
	if (*pairOnly && *captureApproved) || (*listChats && (*pairOnly || *captureApproved)) || (*unlink && (*pairOnly || *captureApproved || *listChats)) {
		return errors.New("incompatible_modes")
	}
	var allowed map[string]struct{}
	if *captureApproved {
		var err error
		if allowed, err = approvedCaptureChats(true); err != nil {
			return err
		}
		if allowed == nil {
			// chatCaptureAllowed treats a nil scope as "everything"; never let an
			// approved-scope run reach capture without an explicit one.
			return errors.New("approved_chat_scope_required")
		}
	}
	// The linked-device store and every derivative written by this process are
	// secret-bearing local state. Keep safe modes even when the daemon is run
	// manually instead of through the systemd unit (which also sets UMask=0077).
	syscall.Umask(0o077)
	configureDeviceIdentity()

	if *listChats {
		stateDir, err := resolveStateDir()
		if err != nil {
			return errors.New("state_dir_unavailable")
		}
		dbPath := filepath.Join(stateDir, sessionDBName)
		if info, err := os.Stat(dbPath); err != nil || !info.Mode().IsRegular() {
			return errors.New("session_not_paired")
		}
		release, err := holdBridgeSessionLock(stateDir)
		if err != nil {
			return err
		}
		defer release()
		container, err := openSessionContainer(dbPath)
		if err != nil {
			return errors.New("session_store_failed")
		}
		defer container.Close()
		return deps.listChats(stateDir, container)
	}

	if *unlink {
		stateDir, err := resolveStateDir()
		if err != nil {
			return errors.New("state_dir_unavailable")
		}
		dbPath := filepath.Join(stateDir, sessionDBName)
		if info, err := os.Stat(dbPath); err != nil || !info.Mode().IsRegular() {
			// Nothing was ever linked from here.
			clearHelperState(stateDir)
			fmt.Println(`{"unlinked":true}`)
			return nil
		}
		release, err := holdBridgeSessionLock(stateDir)
		if err != nil {
			return err
		}
		defer release()
		container, err := openSessionContainer(dbPath)
		if err != nil {
			return errors.New("session_store_failed")
		}
		defer container.Close()
		return deps.unlink(stateDir, container)
	}

	if *pairOnly {
		// Pairing never captures: it ignores the native-capture switch and
		// creates no spool directory.
		stateDir, err := resolveStateDir()
		if err != nil {
			return err
		}
		dbPath := filepath.Join(stateDir, sessionDBName)
		container, err := openSessionContainer(dbPath)
		if err != nil {
			return fmt.Errorf("opening session store %s: %w", dbPath, err)
		}
		return deps.pairOnly(stateDir, container)
	}

	// Resolve the startup mode before touching the state dir, the session
	// store, or the provider: an unusable native-mode request must fail without
	// creating state or opening a session.
	native, err := readNativeCaptureConfig()
	if err != nil {
		return err
	}

	stateDir, err := resolveStateDir()
	if err != nil {
		return err
	}
	spoolDir := filepath.Join(stateDir, spoolDirName)
	if err := os.MkdirAll(spoolDir, 0o700); err != nil {
		return fmt.Errorf("creating spool dir %s: %w", spoolDir, err)
	}
	// Owner-only even when the folder was made by something else first: the spool is append-only for this
	// process and rewritten only by Olympus's own clearing of Secrets, so no other local user may write it.
	if err := os.Chmod(spoolDir, 0o700); err != nil {
		return fmt.Errorf("making spool dir %s owner-only: %w", spoolDir, err)
	}

	dbPath := filepath.Join(stateDir, sessionDBName)
	container, err := openSessionContainer(dbPath)
	if err != nil {
		return fmt.Errorf("opening session store %s: %w", dbPath, err)
	}

	if native.Active {
		client, writer, fatalEvents, err := deps.native(stateDir, spoolDir, native, allowed, container)
		if err != nil {
			return err
		}
		deps.wait(client, writer, fatalEvents)
		return nil
	}

	client, writer, fatalEvents := deps.manual(stateDir, spoolDir, allowed, container)
	deps.wait(client, writer, fatalEvents)
	return nil
}

// runPairOnlyMode is the --pair-only entry point: it builds a client whose
// logger can emit only the fixed unsupported-step indicators and runs the
// pairing flow under a signal-cancelled context, so SIGINT/SIGTERM end it as
// pairing_cancelled instead of leaving a half-open session.
func runPairOnlyMode(stateDir string, container *sqlstore.Container) error {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	device, err := container.GetFirstDevice(ctx)
	if err != nil {
		writePairingStatus(stateDir, map[string]string{"status": "failed", "reason": "session_store_failed"})
		return errors.New("session_store_failed")
	}
	unsupported := make(chan string, 1)
	useCurrentWAVersion(ctx)
	client := newWhatsmeowClient(device, &pairingDiagnosticLogger{stateDir: stateDir, unsupported: unsupported})
	keepHistoryForCapture(client, stateDir)
	return runPairOnly(ctx, client, container, stateDir, unsupported)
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
	fmt.Fprintf(l.w, "[%s %s] %s\n", l.module, level, fmt.Sprintf(msg, args...))
}

// newWhatsmeowClient is the only place a capture client is constructed, so the
// startup paths can be exercised with a stub that can never reach a provider.
func newWhatsmeowClient(device *store.Device, logger waLog.Logger) *whatsmeow.Client {
	return whatsmeow.NewClient(device, logger)
}

// startManualPairing is the historic operator path: reuse a paired session, or
// run QR pairing when the store has no device yet. It returns the fatal-exit
// channel for the steady-state loop.
func startManualPairing(stateDir string, spoolDir string, allowed map[string]struct{}, container *sqlstore.Container) (*whatsmeow.Client, *spoolWriter, chan string) {
	ctx := context.Background()
	device, err := container.GetFirstDevice(ctx)
	if err != nil {
		log.Fatalf("olympus-whatsapp-bridge: loading device from session store: %v", err)
	}

	client := newWhatsmeowClient(device, waLog.Stdout("Client", "INFO", true))
	writer := newSpoolWriter(spoolDir)
	audioStore := newAudioMediaStore(stateDir, client)
	// What a bridge killed mid-download left behind goes before anything is captured.
	audioStore.sweepTemps(time.Now())
	audioStore.floor.status = writer.status
	audioStore.floor.onRoom = func() { audioStore.drainWaiting(ctx, writer.enqueueWait) }
	go audioStore.floor.watch(ctx)
	go writer.run()

	fatalEvents := make(chan string, 1)
	client.AddEventHandler(func(evt any) {
		handleEvent(ctx, client, audioStore, writer, fatalEvents, nil, allowed, evt)
	})

	if client.Store.ID == nil {
		// First run: pair as a linked device. The QR channel must be opened
		// before Connect. Each fresh code always goes to ${state}/qr.txt and
		// only reaches stdout during an intentional foreground pairing run.
		qrChan, err := client.GetQRChannel(ctx)
		if err != nil {
			log.Fatalf("olympus-whatsapp-bridge: opening QR channel: %v", err)
		}
		connectWithBackoff(client)
		paired := false
		for item := range qrChan {
			if err := rejectUnsupportedPairing(item.Event, stateDir); err != nil {
				client.Disconnect()
				log.Fatalf("olympus-whatsapp-bridge: %v", err)
			}
			switch item.Event {
			case whatsmeow.QRChannelEventCode:
				emitQR(item.Code, stateDir, qrStdoutEnabled())
			case whatsmeow.QRChannelSuccess.Event:
				paired = true
				removeQRFile(stateDir)
				log.Printf("olympus-whatsapp-bridge: paired successfully; capturing messages")
			case whatsmeow.QRChannelTimeout.Event:
				removeQRFile(stateDir)
				log.Fatalf("olympus-whatsapp-bridge: pairing timed out before the QR code was scanned; restart the daemon to get a fresh code")
			case whatsmeow.QRChannelEventError:
				removeQRFile(stateDir)
				log.Fatalf("olympus-whatsapp-bridge: pairing failed: %v", item.Error)
			default:
				log.Printf("olympus-whatsapp-bridge: pairing event %q", item.Event)
			}
		}
		if !paired {
			log.Fatalf("olympus-whatsapp-bridge: pairing did not complete; restart the daemon to retry")
		}
	} else {
		connectWithBackoff(client)
		// Never put a WhatsApp account identifier into operational logs.
		log.Print(existingSessionConnectedLogLine())
		// History the pair-only run kept, now read with the owner's chat choice.
		go drainKeptHistory(ctx, client, audioStore, writer, allowed, stateDir)
		go audioStore.drainWaiting(ctx, writer.enqueueWait)
	}
	return client, writer, fatalEvents
}

// steady state: whatsmeow's auto-reconnect handles transient drops with its own
// backoff. We only exit on signals or on fatal session events (logged out,
// stream replaced) — systemd's Restart=always brings the daemon back.
// A passkey challenge requires a real authenticator and explicit user flow.
// Never leave an obsolete QR visible or pretend that headless pairing finished.
func rejectUnsupportedPairing(event, stateDir string) error {
	if event != whatsmeow.QRChannelEventPasskeyRequest && event != whatsmeow.QRChannelEventPasskeyResponse {
		return nil
	}
	removeQRFile(stateDir)
	return errors.New("interactive passkey authentication is required and is not supported by this bridge; pairing stopped")
}

func runUntilExit(client *whatsmeow.Client, writer *spoolWriter, fatalEvents chan string) {
	sig := make(chan os.Signal, 1)
	signal.Notify(sig, os.Interrupt, syscall.SIGTERM)
	select {
	case s := <-sig:
		log.Printf("olympus-whatsapp-bridge: received %v, shutting down", s)
		client.Disconnect()
		writer.close()
	case reason := <-fatalEvents:
		client.Disconnect()
		writer.close()
		log.Fatalf("olympus-whatsapp-bridge: %s", reason)
	}
}

func runPairOnly(ctx context.Context, client *whatsmeow.Client, container *sqlstore.Container, stateDir string, unsupported <-chan string) (resultErr error) {
	defer removePairOnlyQR(stateDir)
	defer client.Disconnect()
	stopCancellation := context.AfterFunc(ctx, client.Disconnect)
	defer stopCancellation()
	defer func() {
		status := map[string]string{"status": "linked"}
		if resultErr != nil {
			status = map[string]string{"status": "failed", "reason": resultErr.Error()}
		}
		writePairingStatus(stateDir, status)
	}()
	terminal := openPairingTerminal()
	defer terminal.close()
	if client.Store.ID == nil {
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
			path, err := writeQRPNG(code, stateDir)
			if err != nil {
				return errors.New("qr_artifact_failed")
			}
			terminal.showQR(code, lifetime)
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
					writePairingStatus(stateDir, map[string]string{"status": "qr_refreshed", "step": "companion_reg_refresh"})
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
	if err != nil || persisted == nil || !pairingReceiptReady(client.IsLoggedIn(), client.Store.ID, persisted.ID) {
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
func pairingEvents(client *whatsmeow.Client) (<-chan any, <-chan struct{}, func()) {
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
	unsupported chan<- string
}

func (l *pairingDiagnosticLogger) Debugf(format string, args ...interface{}) {
	if format == "Rotating ADV secrets in remaining QR codes" && len(args) == 0 {
		writePairingStatus(l.stateDir, map[string]string{"status": "qr_refreshed", "step": "companion_reg_refresh"})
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
	writePairingStatus(l.stateDir, map[string]string{"status": "unsupported_link_step", "step": kind})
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
	data, _ := json.Marshal(status)
	file, err := os.CreateTemp(stateDir, ".pairing-status-*")
	if err != nil {
		return
	}
	name := file.Name()
	defer os.Remove(name)
	if _, err = file.Write(append(data, '\n')); err != nil {
		file.Close()
		return
	}
	if err = file.Close(); err != nil {
		return
	}
	_ = os.Rename(name, filepath.Join(stateDir, "pairing-status.json"))
}

func pairingReceiptReady(authenticated bool, currentID, persistedID *types.JID) bool {
	return authenticated && currentID != nil && persistedID != nil && currentID.String() == persistedID.String()
}

func emitPairingEvent(event map[string]any) {
	payload, _ := json.Marshal(event)
	fmt.Println(string(payload))
}

func approvedCaptureChats(required bool) (map[string]struct{}, error) {
	if !required {
		return nil, nil
	}
	value := strings.TrimSpace(os.Getenv(allowedChatsEnv))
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

// sessionFactory builds the capture client from an already paired device.
type sessionFactory func(device *store.Device, logger waLog.Logger) *whatsmeow.Client

// startNativeCapture is the managed-service startup path. It NEVER initiates QR
// pairing: an unpaired session store is a categorical configuration error, not
// something to "fix" by starting a login flow a service must not drive. The
// readiness receipt is published only after the provider has authenticated the
// reused session and reported Connected.
func startNativeCapture(stateDir string, spoolDir string, native nativeCaptureConfig, allowed map[string]struct{}, container *sqlstore.Container, newSession sessionFactory) (*whatsmeow.Client, *spoolWriter, chan string, error) {
	ctx := context.Background()
	device, err := container.GetFirstDevice(ctx)
	if err != nil {
		return nil, nil, nil, fmt.Errorf("loading device from session store: %w", err)
	}
	if device == nil || device.ID == nil {
		return nil, nil, nil, fmt.Errorf(
			"native capture requires an already paired WhatsApp session in the session store, but the store is unpaired; pair it manually first (run without %s=true and scan the QR), then start the service again",
			nativeCaptureEnv,
		)
	}

	// Only a paired store reaches the provider, and only the factory below can
	// open a connection.
	client := newSession(device, waLog.Stdout("Client", "INFO", true))
	writer := newSpoolWriter(spoolDir)
	audioStore := newAudioMediaStore(stateDir, client)
	// What a bridge killed mid-download left behind goes before anything is captured.
	audioStore.sweepTemps(time.Now())
	audioStore.floor.status = writer.status
	audioStore.floor.onRoom = func() { audioStore.drainWaiting(ctx, writer.enqueueWait) }
	go audioStore.floor.watch(ctx)
	go writer.run()

	fatalEvents := make(chan string, 1)
	markReady := nativeReadinessPublisher(stateDir, native.InstanceID, client.IsLoggedIn, fatalEvents)
	client.AddEventHandler(func(evt any) {
		handleEvent(ctx, client, audioStore, writer, fatalEvents, markReady, allowed, evt)
	})

	connectWithBackoff(client)
	log.Print(existingSessionConnectedLogLine())
	// History the pair-only run kept, now read with the owner's chat choice.
	go drainKeptHistory(ctx, client, audioStore, writer, allowed, stateDir)
	go audioStore.drainWaiting(ctx, writer.enqueueWait)
	return client, writer, fatalEvents, nil
}

// Readiness requires the library's authenticated session state, never just an
// open socket. The callback is invoked only for the Connected event.
func nativeReadinessPublisher(stateDir, instanceID string, authenticated func() bool, fatalEvents chan string) func() {
	var readyOnce sync.Once
	return func() {
		if !authenticated() {
			return
		}
		readyOnce.Do(func() {
			if err := writeReadinessReceipt(stateDir, instanceID); err != nil {
				reportFatal(fatalEvents, "could not publish native capture readiness; check the private state directory")
			}
		})
	}
}

// nativeServiceReadiness is the startup-proof receipt the Olympus native
// service reads from the state dir. It carries process identity only: no phone
// number, JID, device keys, or any captured content may be added here.
type nativeServiceReadiness struct {
	Kind       string `json:"kind"`
	InstanceID string `json:"instance_id"`
	PID        int    `json:"pid"`
	Paired     bool   `json:"paired"`
	Connected  bool   `json:"connected"`
}

// writeReadinessReceipt publishes the receipt atomically (temp file + rename)
// with 0600 mode so a reader never observes a partially written file and no
// other local user can read the service identity.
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
	payload = append(payload, '\n')
	return writeFileAtomicPrivate(filepath.Join(stateDir, readinessName), payload)
}

func writeFileAtomicPrivate(path string, payload []byte) error {
	dir := filepath.Dir(path)
	tmp, err := os.CreateTemp(dir, "."+filepath.Base(path)+".tmp")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	defer os.Remove(tmpName)
	if err := tmp.Chmod(readinessFileMode); err != nil {
		tmp.Close()
		return err
	}
	if _, err := tmp.Write(payload); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpName, path); err != nil {
		return err
	}
	return os.Chmod(path, readinessFileMode)
}

func qrStdoutEnabled() bool {
	value, configured := os.LookupEnv(qrStdoutEnv)
	if !configured {
		return true
	}
	switch strings.ToLower(strings.TrimSpace(value)) {
	case "1", "true", "yes", "on":
		return true
	default:
		return false
	}
}

func resolveStateDir() (string, error) {
	if dir := os.Getenv(stateDirEnv); dir != "" {
		return dir, os.MkdirAll(dir, 0o700)
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "", fmt.Errorf("%s is unset and the home directory is unknown: %w", stateDirEnv, err)
	}
	dir := filepath.Join(home, defaultStateRel)
	return dir, os.MkdirAll(dir, 0o700)
}

func connectWithBackoff(client *whatsmeow.Client) {
	backoff := connectBackoffMin
	for {
		err := client.Connect()
		if err == nil || errors.Is(err, whatsmeow.ErrAlreadyConnected) {
			return
		}
		log.Printf("olympus-whatsapp-bridge: connect failed (%v); retrying in %s", err, backoff)
		time.Sleep(backoff)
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
func handleEvent(ctx context.Context, client *whatsmeow.Client, audioStore *audioMediaStore, writer *spoolWriter, fatalEvents chan<- string, markReady func(), allowed map[string]struct{}, evt any) {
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
			groupNamesFor(ctx, client, helperDirOf(writer.spoolDir)).remember(v.JID, v.Name.Name)
		}
	case *events.HistorySync:
		// The SDK dispatches these from its own history goroutine, never the
		// live event loop, so spooling may wait for queue room (#852).
		spoolHistorySync(ctx, client, audioStore, writer, allowed, v.Data)
	case *events.Disconnected:
		writer.markConnected(false)
		log.Printf("olympus-whatsapp-bridge: disconnected; whatsmeow auto-reconnect will retry with backoff")
	case *events.Connected:
		writer.markConnected(true)
		log.Printf("olympus-whatsapp-bridge: connected")
		if writer != nil {
			if cache := groupNamesFor(ctx, client, helperDirOf(writer.spoolDir)); cache != nil {
				go cache.seedFromJoined()
			}
		}
		// Native capture publishes its startup proof here and nowhere earlier:
		// Connected means this process authenticated the reused session, so a
		// receipt can never outrun provider authentication.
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

func reportFatal(fatalEvents chan<- string, reason string) {
	select {
	case fatalEvents <- reason:
	default:
	}
}

func recordFromMessage(ctx context.Context, client *whatsmeow.Client, audioStore *audioMediaStore, evt *events.Message) (spoolRecord, bool) {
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

func resolveMessageMentions(ctx context.Context, client *whatsmeow.Client, msg *waE2E.Message, text string) (string, map[string]string) {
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

func mentionDisplayName(ctx context.Context, client *whatsmeow.Client, jid types.JID) string {
	if client == nil || client.Store == nil {
		return ""
	}
	if isOwnJID(client, jid) {
		return "you"
	}
	contactJID := jid
	if jid.Server == types.HiddenUserServer && client.Store.LIDs != nil {
		if pn, err := client.Store.LIDs.GetPNForLID(ctx, jid); err == nil && pn.User != "" {
			contactJID = pn
		}
	}
	if contactJID.Server == types.DefaultUserServer && client.Store.Contacts != nil {
		contact, err := client.Store.Contacts.GetContact(ctx, contactJID)
		if err == nil && contact.Found {
			return contactInfoDisplayName(contact)
		}
	}
	return ""
}

func isOwnJID(client *whatsmeow.Client, jid types.JID) bool {
	if client == nil || client.Store == nil || jid.User == "" {
		return false
	}
	if ownLID := client.Store.GetLID(); ownLID.User != "" && ownLID.User == jid.User && ownLID.Server == jid.Server {
		return true
	}
	ownPN := client.Store.GetJID()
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
	downloader mediaDownloader
	// The free-space floor and the downloads waiting for it, shared by every kind (media_waiting.go).
	floor *mediaFloor
	// Pictures and videos are saved beside the voice notes inside the hand-over,
	// each kind in its own folder (nil: that kind keeps metadata only).
	images *audioMediaStore
	video  *audioMediaStore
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
		downloader: downloader,
		floor:      floor,
		images:     &audioMediaStore{helperDir: stateDir, dir: filepath.Join(mediaRoot, "images"), downloader: downloader, floor: floor},
		video:      &audioMediaStore{helperDir: stateDir, dir: filepath.Join(mediaRoot, "video"), downloader: downloader, floor: floor},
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
func chatDisplayName(ctx context.Context, client *whatsmeow.Client, chat types.JID) string {
	if client == nil {
		return ""
	}
	if chat.Server == types.GroupServer {
		if cache := groupNamesFor(ctx, client, ""); cache != nil {
			return cache.nameFor(chat)
		}
		return ""
	}
	if client.Store == nil {
		return ""
	}
	return chatDisplayNameFromStores(ctx, client.Store.Contacts, client.Store.LIDs, chat)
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
func senderSavedName(ctx context.Context, client *whatsmeow.Client, sender types.JID) string {
	if client == nil || client.Store == nil {
		return ""
	}
	return savedNameFromStores(ctx, client.Store.Contacts, client.Store.LIDs, sender)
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
	if err != nil || !contact.Found {
		return ""
	}
	return sanitizePreviewField(contact.FullName, senderContactNameMaxBytes)
}

func contactDisplayName(ctx context.Context, contacts contactLookup, jid types.JID) string {
	contact, err := contacts.GetContact(ctx, jid)
	if err != nil || !contact.Found {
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

// spoolSeqPath keeps the monotonic batch counter beside session.db (outside the
// hand-over so emptying spool/ never resets the sequence).
func spoolSeqPath(spoolDir string) string {
	clean := filepath.Clean(spoolDir)
	if filepath.Base(clean) == spoolDirName {
		return filepath.Join(filepath.Dir(clean), spoolSeqName)
	}
	return filepath.Join(clean, "."+spoolSeqName)
}

func readSpoolSeq(path string) uint64 {
	raw, err := os.ReadFile(path)
	if err != nil {
		return 0
	}
	n, err := strconv.ParseUint(strings.TrimSpace(string(raw)), 10, 64)
	if err != nil {
		return 0
	}
	return n
}

// clearHelperState removes helper-owned state files when unlinking an account.
func clearHelperState(stateDir string) {
	for _, name := range []string{
		sessionDBName,
		sessionDBName + "-wal",
		sessionDBName + "-shm",
		mediaWaitingFileName,
		groupNamesFileName,
		captureStatusName,
		"pairing-status.json",
		readinessName,
		qrPNGFileName,
		qrFileName,
		spoolSeqName,
	} {
		_ = os.Remove(filepath.Join(stateDir, name))
	}
	_ = os.RemoveAll(filepath.Join(stateDir, historyPendingDir))
}

// spoolWriter serializes all hand-over writes through one goroutine. Each batch
// becomes one complete file written under a dot-prefixed temp name, fsynced,
// and renamed into spool/ under a monotonically increasing counter name.
type spoolWriter struct {
	spoolDir string
	seqPath  string
	seq      uint64
	records  chan spoolRecord
	done     chan struct{}
	status   *captureStatus
}

func newSpoolWriter(spoolDir string) *spoolWriter {
	seqPath := spoolSeqPath(spoolDir)
	return &spoolWriter{
		spoolDir: spoolDir,
		seqPath:  seqPath,
		seq:      readSpoolSeq(seqPath),
		records:  make(chan spoolRecord, spoolQueueSize),
		done:     make(chan struct{}),
		status:   newCaptureStatus(spoolDir),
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
		for {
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

func (w *spoolWriter) writeBatch(batch []spoolRecord) error {
	if len(batch) == 0 {
		return nil
	}
	if err := os.MkdirAll(w.spoolDir, 0o700); err != nil {
		return fmt.Errorf("creating spool dir %s: %w", w.spoolDir, err)
	}
	tmp, err := os.CreateTemp(w.spoolDir, ".batch-*.tmp")
	if err != nil {
		return fmt.Errorf("creating batch temp in %s: %w", w.spoolDir, err)
	}
	tmpName := tmp.Name()
	renamed := false
	defer func() {
		if !renamed {
			_ = os.Remove(tmpName)
		}
	}()
	if err := tmp.Chmod(0o600); err != nil {
		tmp.Close()
		return err
	}
	for _, rec := range batch {
		line, err := json.Marshal(rec)
		if err != nil {
			tmp.Close()
			return fmt.Errorf("encoding spool record: %w", err)
		}
		if _, err := tmp.Write(append(line, '\n')); err != nil {
			tmp.Close()
			return fmt.Errorf("writing batch temp %s: %w", tmpName, err)
		}
	}
	if err := tmp.Sync(); err != nil {
		tmp.Close()
		return fmt.Errorf("fsync %s: %w", tmpName, err)
	}
	if err := tmp.Close(); err != nil {
		return fmt.Errorf("closing %s: %w", tmpName, err)
	}
	next := w.seq
	if onDisk := readSpoolSeq(w.seqPath); onDisk > next {
		next = onDisk
	}
	next++
	if err := writeFileAtomicPrivate(w.seqPath, []byte(fmt.Sprintf("%d\n", next))); err != nil {
		return fmt.Errorf("persisting spool sequence %s: %w", w.seqPath, err)
	}
	w.seq = next
	finalPath := filepath.Join(w.spoolDir, fmt.Sprintf("%020d.jsonl", next))
	if err := os.Rename(tmpName, finalPath); err != nil {
		return fmt.Errorf("publishing batch %s: %w", finalPath, err)
	}
	renamed = true
	if dir, err := os.Open(w.spoolDir); err == nil {
		_ = dir.Sync()
		_ = dir.Close()
	}
	return nil
}

// --- Pairing QR ---------------------------------------------------------------

func writeQRPNG(code string, stateDir string) (string, error) {
	encoded, err := qr.Encode(code, qr.L)
	if err != nil {
		return "", err
	}
	path := filepath.Join(stateDir, qrPNGFileName)
	temporary := path + ".tmp"
	file, err := os.OpenFile(temporary, os.O_TRUNC|os.O_CREATE|os.O_WRONLY, 0o600)
	if err != nil {
		return "", err
	}
	removeTemporary := true
	defer func() {
		file.Close()
		if removeTemporary {
			_ = os.Remove(temporary)
		}
	}()
	if _, err := file.Write(encoded.PNG()); err != nil {
		return "", err
	}
	if err := file.Sync(); err != nil {
		return "", err
	}
	if err := file.Close(); err != nil {
		return "", err
	}
	if err := os.Rename(temporary, path); err != nil {
		return "", err
	}
	removeTemporary = false
	if err := os.Chmod(path, 0o600); err != nil {
		return "", err
	}
	return path, nil
}

type pairingTerminal struct {
	writer io.WriteCloser
	shown  bool
	count  int
}

func openPairingTerminal() *pairingTerminal {
	terminal := &pairingTerminal{}
	if pairTTYQREnabled() {
		terminal.writer, _ = os.OpenFile("/dev/tty", os.O_WRONLY, 0)
	}
	return terminal
}

func (terminal *pairingTerminal) showQR(code string, lifetime time.Duration) {
	if terminal.writer == nil {
		return
	}
	if !terminal.shown {
		// Alternate screen preserves the user's shell and removes expired QR
		// codes from view when pairing ends, without clearing scrollback.
		fmt.Fprint(terminal.writer, "\033[?1049h")
		terminal.shown = true
	}
	terminal.count++
	fmt.Fprint(terminal.writer, "\033[2J\033[H")
	fmt.Fprintf(terminal.writer, "WhatsApp pairing — current QR %d (refreshes in %ds)\n", terminal.count, int(lifetime.Seconds()))
	fmt.Fprintln(terminal.writer, "Scan with WhatsApp: Settings > Linked devices > Link a device")
	fmt.Fprintln(terminal.writer, "Only this QR is current. Waiting for WhatsApp to confirm linking…")
	qrterminal.GenerateHalfBlock(code, qrterminal.L, terminal.writer)
}

func (terminal *pairingTerminal) close() {
	if terminal.writer == nil {
		return
	}
	if terminal.shown {
		fmt.Fprint(terminal.writer, "\033[?1049l")
	}
	terminal.writer.Close()
	terminal.writer = nil
}

func pairTTYQREnabled() bool {
	value := strings.ToLower(strings.TrimSpace(os.Getenv(pairTTYQREnv)))
	return value == "" || value == "1" || value == "true" || value == "yes" || value == "on"
}

func removePairOnlyQR(stateDir string) {
	if err := os.Remove(filepath.Join(stateDir, qrPNGFileName)); err != nil && !os.IsNotExist(err) {
		log.Print("olympus-whatsapp-bridge: could not remove pairing QR")
	}
}

func emitQR(code string, stateDir string, showOnStdout bool) {
	if showOnStdout {
		fmt.Println("Scan this QR with WhatsApp on the phone: Settings > Linked Devices > Link a Device")
		qrterminal.GenerateHalfBlock(code, qrterminal.L, os.Stdout)
	}

	path := filepath.Join(stateDir, qrFileName)
	file, err := os.OpenFile(path, os.O_TRUNC|os.O_CREATE|os.O_WRONLY, 0o600)
	if err != nil {
		log.Printf("olympus-whatsapp-bridge: cannot write %s: %v", path, err)
		return
	}
	defer file.Close()
	// Plain block characters (no ANSI escapes) so `cat qr.txt` works anywhere.
	qrterminal.GenerateWithConfig(code, qrterminal.Config{
		Level:     qrterminal.L,
		Writer:    file,
		BlackChar: "██",
		WhiteChar: "  ",
		QuietZone: 2,
	})
	fmt.Fprintln(file, "Scan with WhatsApp: Settings > Linked Devices > Link a Device")
	log.Printf("olympus-whatsapp-bridge: QR code written to %s (codes rotate ~every 20s; re-read the file if scanning fails)", path)
}

func removeQRFile(stateDir string) {
	if err := os.Remove(filepath.Join(stateDir, qrFileName)); err != nil && !os.IsNotExist(err) {
		log.Printf("olympus-whatsapp-bridge: could not remove qr.txt: %v", err)
	}
}

// runUnlinkMode is the --unlink entry point: it logs the linked device out of
// WhatsApp, which removes it from the phone's linked devices and clears the
// session store. When WhatsApp cannot be reached it still forgets the device
// here and says unlink_offline, so the owner knows the phone entry remains.
func runUnlinkMode(ctx context.Context, container *sqlstore.Container) error {
	device, err := container.GetFirstDevice(ctx)
	if err != nil {
		return errors.New("session_store_failed")
	}
	if device == nil || device.ID == nil {
		return nil
	}
	client := newWhatsmeowClient(device, waLog.Noop)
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
