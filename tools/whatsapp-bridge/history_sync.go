package main

// Pairing and capture history sync (#852, Rules 1–3). Every mode sets manual
// history download so whatsmeow never deletes the provider's blob on callback
// return. Every incoming HistorySyncNotification is kept in a tagged leaf
// under spool/.history-pending/ (inside the hand-over, dot-prefixed so
// ctx.local.list('spool') never shows it). One worker drains kept
// notifications one at a time; a kept file is retired ONLY by the ready batch
// carrying its last record (completion.json), and the provider's copy is asked
// to be deleted only after that kept file is gone.

import (
	"context"
	"errors"
	"log"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/proto/waHistorySync"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
	"google.golang.org/protobuf/proto"
)

const (
	historyPendingDirName = ".history-pending"
	historyPendingDir     = spoolDirName + "/" + historyPendingDirName
	// A kept notification whose blob is still unreadable after this long is
	// gone from WhatsApp's servers; stop retrying it.
	historyPendingMaxAge = 7 * 24 * time.Hour
)

// historyMessageParser is the one SDK call history capture needs, so tests can
// stand in for the client.
type historyMessageParser func(chat types.JID, msg *waHistorySync.HistorySyncMsg) (*events.Message, bool)

func clientHistoryParser(client providerClient) historyMessageParser {
	return func(chat types.JID, msg *waHistorySync.HistorySyncMsg) (*events.Message, bool) {
		web := msg.GetMessage()
		if web == nil {
			return nil, false
		}
		evt, err := client.ParseWebMessage(chat, web)
		return evt, err == nil && evt != nil
	}
}

// captureHistorySync spools every message of an allowed chat in one history
// blob and returns how many were spooled. Out-of-scope chats are skipped
// before any parsing, by the same rule and community lookup live messages use.
func captureHistorySync(data *waHistorySync.HistorySync, allowed map[string]struct{}, isCommunity communityLookup, parse historyMessageParser, record func(*events.Message) (spoolRecord, bool), spool func(spoolRecord)) int {
	return captureHistorySyncNamed(data, allowed, isCommunity, nil, parse, record, spool)
}

func captureHistorySyncNamed(data *waHistorySync.HistorySync, allowed map[string]struct{}, isCommunity communityLookup, onGroupName func(types.JID, string), parse historyMessageParser, record func(*events.Message) (spoolRecord, bool), spool func(spoolRecord)) int {
	spooled := 0
	for _, conversation := range data.GetConversations() {
		chat, err := types.ParseJID(conversation.GetID())
		if err != nil || chat.IsEmpty() || !captureAllowed(chat, allowed, isCommunity) {
			continue
		}
		if onGroupName != nil && chat.Server == types.GroupServer {
			if name := strings.TrimSpace(conversation.GetName()); name != "" {
				onGroupName(chat, name)
			}
		}
		convAlt := historyConversationAltJID(chat, conversation)
		for _, msg := range conversation.GetMessages() {
			evt, ok := parse(chat, msg)
			if !ok {
				continue
			}
			if !convAlt.IsEmpty() {
				if evt.Info.RecipientAlt.IsEmpty() && isCounterpartUserJID(evt.Info.Chat, convAlt) {
					evt.Info.RecipientAlt = convAlt
				}
				if !evt.Info.IsFromMe && evt.Info.SenderAlt.IsEmpty() && isCounterpartUserJID(evt.Info.Sender, convAlt) {
					evt.Info.SenderAlt = convAlt
				}
			}
			if rec, ok := record(evt); ok {
				spool(rec)
				spooled++
			}
		}
	}
	return spooled
}

func spoolHistorySyncWithCompletion(ctx context.Context, client providerClient, audioStore *audioMediaStore, writer *spoolWriter, allowed map[string]struct{}, data *waHistorySync.HistorySync, completion *historyFileCompletion) int {
	var onGroupName func(types.JID, string)
	if writer != nil {
		if cache := groupNamesFor(ctx, client, helperDirOf(writer.spoolDir)); cache != nil {
			onGroupName = cache.remember
		}
	}
	lookups := lookupsFromClient(ctx, client, historySyncLIDLookup(data))
	var pending *spoolRecord
	n := captureHistorySyncNamed(data, allowed, communityLookupFor(ctx, client), onGroupName, clientHistoryParser(client),
		func(evt *events.Message) (spoolRecord, bool) { return buildSpoolRecord(ctx, lookups, audioStore, evt) },
		func(rec spoolRecord) {
			if pending != nil {
				writer.enqueueWait(*pending)
			}
			copyRec := rec
			pending = &copyRec
		},
	)
	if pending != nil {
		pending.retireHistory = completion
		writer.enqueueWait(*pending)
	}
	log.Printf("olympus-whatsapp-bridge: history sync (%s, chunk %d): %d messages from allowed chats", data.GetSyncType(), data.GetChunkOrder(), n)
	return n
}

// historySyncNotificationOf is the history-sync notification a message carries,
// if any. Only the owner's own device sends them.
func historySyncNotificationOf(evt *events.Message) *waE2E.HistorySyncNotification {
	if evt == nil || !evt.Info.IsFromMe {
		return nil
	}
	msg := evt.Message
	if inner := msg.GetDeviceSentMessage().GetMessage(); inner != nil {
		msg = inner
	}
	return msg.GetProtocolMessage().GetHistorySyncNotification()
}

func keepHistorySyncNotification(stateDir, messageID string, notif *waE2E.HistorySyncNotification) error {
	_, err := keepHistorySyncNotificationWith(stateDir, "", "", messageID, notif, nil)
	return err
}

// ensureHistoryPendingLeaf returns the one tagged leaf under
// spool/.history-pending/, reusing an existing leaf when present or creating
// one otherwise (Ruling 2, Rule 3).
func ensureHistoryPendingLeaf(stateDir string) (string, error) {
	parent, err := ensureTaggedParent(stateDir, historyPendingRel...)
	if err != nil {
		return "", err
	}
	var existing string
	err = forEachRootDirName(parent, func(name string) error {
		if existing != "" || name == bridgeDirTagName || !isHex32(name) {
			return nil
		}
		state, serr := leafDirState(parent, name)
		if serr != nil {
			return serr
		}
		if state == dirOwned {
			existing = name
		}
		return nil
	})
	closeReadOnly(parent)
	if err != nil {
		return "", err
	}
	if existing != "" {
		return existing, nil
	}
	return createTaggedLeaf(stateDir, historyPendingRel)
}

// keepHistorySyncNotificationWith stages one notification in the run's leaf
// spool/.tmp/<runLeaf>/history/ and moves it into the tagged leaf under
// spool/.history-pending/<histLeaf>/ via replaceBridgeOwned.
func keepHistorySyncNotificationWith(stateDir, runLeaf, histLeaf, messageID string, notif *waE2E.HistorySyncNotification, onWrite func(string)) (outLeaf string, retErr error) {
	data, err := proto.Marshal(notif)
	if err != nil {
		return histLeaf, err
	}

	useRunLeaf := runLeaf
	if useRunLeaf == "" {
		useRunLeaf, err = createTaggedLeaf(stateDir, spoolTmpRel)
		if err != nil {
			return histLeaf, err
		}
		defer func() {
			if cerr := removeBridgeOwned(stateDir, removeLeafTree, spoolTmpRel, useRunLeaf, nil); cerr != nil && retErr == nil {
				retErr = cerr
			}
		}()
	}
	leafRoot, err := openTaggedLeaf(stateDir, spoolTmpRel, useRunLeaf)
	if err != nil {
		return histLeaf, err
	}
	defer closeReadOnly(leafRoot)
	histStage, err := ensureSubdirInLeaf(leafRoot, "history")
	if err != nil {
		return histLeaf, err
	}
	defer closeReadOnly(histStage)

	name := safeHistoryFileName(messageID)
	suffix, err := randomHex(8)
	if err != nil {
		return histLeaf, err
	}
	tmpName := name + "." + suffix + ".tmp"
	renamed := false
	defer func() {
		if !renamed {
			if cerr := removeBridgeOwned(stateDir, removeFileInLeaf, spoolTmpRel, useRunLeaf, []string{"history", tmpName}); cerr != nil {
				log.Printf("olympus-whatsapp-bridge: cleanup staged history %s: %v", tmpName, cerr)
			}
		}
	}()
	if err := writePrivateFile(histStage, tmpName, data); err != nil {
		return histLeaf, err
	}
	if onWrite != nil {
		onWrite("history_staging")
	}
	useHistLeaf := histLeaf
	if useHistLeaf == "" {
		useHistLeaf, err = ensureHistoryPendingLeaf(stateDir)
		if err != nil {
			return histLeaf, err
		}
	}
	srcRel := spoolDirName + "/" + spoolTmpDirName + "/" + useRunLeaf + "/history/" + tmpName
	dstRel := historyPendingDir + "/" + useHistLeaf + "/" + name
	if err := replaceBridgeOwned(stateDir, replaceFileInLeaf, srcRel, dstRel); err != nil {
		return useHistLeaf, err
	}
	renamed = true
	if err := syncDir(filepath.Join(stateDir, spoolDirName, historyPendingDirName, useHistLeaf)); err != nil {
		return useHistLeaf, err
	}
	return useHistLeaf, nil
}

// moveStagedHistoryFromLeaf moves any whole protobuf notification left inside
// an earlier run leaf's history/ directory into the tagged leaf under
// spool/.history-pending/ before the earlier run leaf is removed whole. Any
// disk or rename error stops settlement so the only copy is never lost (Rule 5).
func moveStagedHistoryFromLeaf(stateDir, oldLeaf string) error {
	leafRoot, err := openTaggedLeaf(stateDir, spoolTmpRel, oldLeaf)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	defer closeReadOnly(leafRoot)
	stageRoot, err := openNoFollowDir(leafRoot, "history")
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	defer closeReadOnly(stageRoot)
	stateRoot, err := openHelperDirRoot(stateDir)
	if err != nil {
		return err
	}
	defer closeReadOnly(stateRoot)

	var histLeaf string
	err = forEachRootDirName(stageRoot, func(name string) error {
		info, lerr := stageRoot.Lstat(name)
		if lerr != nil {
			if errors.Is(lerr, os.ErrNotExist) {
				return nil
			}
			return lerr
		}
		if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
			return nil
		}
		raw, rerr := stageRoot.ReadFile(name)
		if rerr != nil {
			if errors.Is(rerr, os.ErrNotExist) {
				return nil
			}
			return rerr
		}
		var notif waE2E.HistorySyncNotification
		if len(raw) == 0 || proto.Unmarshal(raw, &notif) != nil ||
			(notif.GetDirectPath() == "" && len(notif.GetInitialHistBootstrapInlinePayload()) == 0) {
			return nil
		}
		if histLeaf == "" {
			var cerr error
			histLeaf, cerr = ensureHistoryPendingLeaf(stateDir)
			if cerr != nil {
				return cerr
			}
		}
		target := name
		if base, ok := strings.CutSuffix(name, ".tmp"); ok {
			if dot := strings.LastIndexByte(base, '.'); dot > 0 && strings.HasSuffix(base[:dot], ".pb") {
				target = base[:dot]
			}
		}
		if !strings.HasSuffix(target, ".pb") {
			target = safeHistoryFileName(target)
		}
		srcRel := spoolDirName + "/" + spoolTmpDirName + "/" + oldLeaf + "/history/" + name
		dstRel := historyPendingDir + "/" + histLeaf + "/" + target
		if rerr := renameToNewInRoot(stateRoot, srcRel, dstRel); rerr != nil && !errors.Is(rerr, os.ErrExist) {
			return rerr
		}
		return nil
	})
	if err != nil {
		return err
	}
	if histLeaf != "" {
		return syncDir(filepath.Join(stateDir, spoolDirName, historyPendingDirName, histLeaf))
	}
	return nil
}

func safeHistoryFileName(messageID string) string {
	var b strings.Builder
	for _, r := range messageID {
		if (r >= 'A' && r <= 'Z') || (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '-' || r == '_' {
			b.WriteRune(r)
		}
	}
	if b.Len() == 0 {
		b.WriteString("notification")
	}
	return b.String() + ".pb"
}

func keptHistoryFileGone(stateDir, leaf, name string) (bool, error) {
	leafRoot, err := openTaggedLeaf(stateDir, historyPendingRel, leaf)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return true, nil
		}
		return false, err
	}
	defer closeReadOnly(leafRoot)
	_, err = leafRoot.Lstat(name)
	if errors.Is(err, os.ErrNotExist) {
		return true, nil
	}
	if err != nil {
		return false, err
	}
	return false, nil
}

func waitForKeptHistoryGone(ctx context.Context, writer *spoolWriter, stateDir, leaf, name string) (bool, error) {
	for {
		gone, err := keptHistoryFileGone(stateDir, leaf, name)
		if err != nil || gone {
			return gone, err
		}
		if !writer.waitCompletion(ctx) {
			return keptHistoryFileGone(stateDir, leaf, name)
		}
	}
}

// drainKeptHistory drains every tagged leaf under spool/.history-pending/ one
// notification at a time through Rule 1: the kept file is retired only by the
// ready batch carrying its last record, the worker waits (holding no lock) for
// that kept file to be gone before asking the provider to delete its blob and
// before decoding the next notification.
func drainKeptHistory(ctx context.Context, client providerClient, audioStore *audioMediaStore, writer *spoolWriter, allowed map[string]struct{}, stateDir string) {
	var status *captureStatus
	if writer != nil {
		status = writer.status
	}
	drainKeptHistoryLoop(
		ctx, stateDir, status,
		func(ctx context.Context, notif *waE2E.HistorySyncNotification) (*waHistorySync.HistorySync, error) {
			return client.DownloadHistorySync(ctx, notif, false)
		},
		func(ctx context.Context, notif *waE2E.HistorySyncNotification) {
			if len(notif.GetInitialHistBootstrapInlinePayload()) == 0 && notif.GetDirectPath() != "" {
				if err := client.DeleteMedia(ctx, whatsmeow.MediaHistory, notif.GetDirectPath(), notif.GetFileEncSHA256(), notif.GetEncHandle()); err != nil {
					log.Printf("olympus-whatsapp-bridge: delete provider history blob: %v", err)
					status.recordError()
				}
			}
		},
		func(leaf, name string, decoded *waHistorySync.HistorySync) (bool, error) {
			spooled := spoolHistorySyncWithCompletion(ctx, client, audioStore, writer, allowed, decoded, &historyFileCompletion{Leaf: leaf, Name: name})
			if spooled == 0 {
				if err := removeBridgeOwned(stateDir, removeFileInLeaf, historyPendingRel, leaf, []string{name}); err != nil {
					return false, err
				}
				return true, nil
			}
			return waitForKeptHistoryGone(ctx, writer, stateDir, leaf, name)
		},
	)
}

func drainKeptHistoryWith(
	ctx context.Context,
	stateDir string,
	download func(context.Context, *waE2E.HistorySyncNotification) (*waHistorySync.HistorySync, error),
	deleteMedia func(context.Context, *waE2E.HistorySyncNotification),
	spool func(*waHistorySync.HistorySync),
) {
	drainKeptHistoryLoop(ctx, stateDir, nil, download, deleteMedia, func(leaf, name string, decoded *waHistorySync.HistorySync) (bool, error) {
		if spool != nil {
			spool(decoded)
		}
		if err := removeBridgeOwned(stateDir, removeFileInLeaf, historyPendingRel, leaf, []string{name}); err != nil {
			return false, err
		}
		return true, nil
	})
}

func drainKeptHistoryLoop(
	ctx context.Context,
	stateDir string,
	status *captureStatus,
	download func(context.Context, *waE2E.HistorySyncNotification) (*waHistorySync.HistorySync, error),
	deleteMedia func(context.Context, *waE2E.HistorySyncNotification),
	deliver func(leaf, name string, decoded *waHistorySync.HistorySync) (bool, error),
) {
	now := time.Now()
	for {
		if ctx.Err() != nil {
			return
		}
		parent, err := openTaggedParent(stateDir, historyPendingRel...)
		if err != nil {
			if !errors.Is(err, os.ErrNotExist) {
				log.Printf("olympus-whatsapp-bridge: open kept history parent: %v", err)
				status.recordError()
			}
			return
		}
		var page []string
		err = forEachRootDirName(parent, func(name string) error {
			if name == bridgeDirTagName || !isHex32(name) || len(page) >= dirScanPageSize {
				return nil
			}
			state, serr := leafDirState(parent, name)
			if serr != nil {
				return serr
			}
			if state == dirOwned {
				page = append(page, name)
			}
			return nil
		})
		closeReadOnly(parent)
		if err != nil {
			log.Printf("olympus-whatsapp-bridge: scan kept history leaves: %v", err)
			status.recordError()
			return
		}
		if len(page) == 0 {
			return
		}
		sort.Strings(page)
		removedAny := false
		for _, leaf := range page {
			if drainHistoryLeaf(ctx, stateDir, leaf, now, status, download, deleteMedia, deliver) {
				removedAny = true
			}
		}
		if !removedAny {
			return
		}
	}
}

func drainHistoryLeaf(
	ctx context.Context,
	stateDir, leaf string,
	now time.Time,
	status *captureStatus,
	download func(context.Context, *waE2E.HistorySyncNotification) (*waHistorySync.HistorySync, error),
	deleteMedia func(context.Context, *waE2E.HistorySyncNotification),
	deliver func(leaf, name string, decoded *waHistorySync.HistorySync) (bool, error),
) bool {
	leafRoot, err := openTaggedLeaf(stateDir, historyPendingRel, leaf)
	if err != nil {
		if !errors.Is(err, os.ErrNotExist) {
			log.Printf("olympus-whatsapp-bridge: open kept history leaf %s: %v", leaf, err)
			status.recordError()
		}
		return false
	}
	var names []string
	err = forEachRootDirName(leafRoot, func(name string) error {
		if name != bridgeDirTagName && len(names) < dirScanPageSize {
			names = append(names, name)
		}
		return nil
	})
	closeReadOnly(leafRoot)
	if err != nil {
		log.Printf("olympus-whatsapp-bridge: list kept history leaf %s: %v", leaf, err)
		status.recordError()
		return false
	}
	sort.Strings(names)
	anyKept := false
	for _, name := range names {
		if ctx.Err() != nil {
			anyKept = true
			break
		}
		lr, oerr := openTaggedLeaf(stateDir, historyPendingRel, leaf)
		if oerr != nil {
			if errors.Is(oerr, os.ErrNotExist) {
				return true
			}
			log.Printf("olympus-whatsapp-bridge: open kept history leaf %s: %v", leaf, oerr)
			status.recordError()
			anyKept = true
			break
		}
		info, lerr := lr.Lstat(name)
		if lerr != nil {
			closeReadOnly(lr)
			if errors.Is(lerr, os.ErrNotExist) {
				continue
			}
			log.Printf("olympus-whatsapp-bridge: stat kept history %s: %v", name, lerr)
			status.recordError()
			anyKept = true
			break
		}
		if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
			closeReadOnly(lr)
			anyKept = true
			continue
		}
		data, rerr := lr.ReadFile(name)
		closeReadOnly(lr)
		if rerr != nil {
			if errors.Is(rerr, os.ErrNotExist) {
				continue
			}
			// Rule 5: an unreadable kept file is an error, never a reason to remove it.
			log.Printf("olympus-whatsapp-bridge: read kept history %s: %v", name, rerr)
			status.recordError()
			anyKept = true
			break
		}
		var notif waE2E.HistorySyncNotification
		if uerr := proto.Unmarshal(data, &notif); uerr != nil {
			// Rule 5: a decode error is never a reason to remove a kept file.
			log.Printf("olympus-whatsapp-bridge: decode kept history %s: %v", name, uerr)
			status.recordError()
			anyKept = true
			continue
		}
		decoded, derr := download(ctx, &notif)
		if derr != nil {
			log.Printf("olympus-whatsapp-bridge: kept history sync could not be read yet: %v", derr)
			status.recordError()
			if now.Sub(info.ModTime()) > historyPendingMaxAge {
				if rmErr := removeBridgeOwned(stateDir, removeFileInLeaf, historyPendingRel, leaf, []string{name}); rmErr != nil {
					log.Printf("olympus-whatsapp-bridge: remove expired kept history %s: %v", name, rmErr)
					anyKept = true
				} else {
					status.recordExpiredHistory()
				}
			} else {
				anyKept = true
			}
			continue
		}
		retired, rerr := deliver(leaf, name, decoded)
		if rerr != nil {
			log.Printf("olympus-whatsapp-bridge: retire kept history %s: %v", name, rerr)
			status.recordError()
			anyKept = true
			break
		}
		if !retired {
			anyKept = true
			break
		}
		if deleteMedia != nil {
			deleteMedia(ctx, &notif)
		}
	}
	if anyKept {
		return false
	}
	lr, oerr := openTaggedLeaf(stateDir, historyPendingRel, leaf)
	if oerr != nil {
		return errors.Is(oerr, os.ErrNotExist)
	}
	onlyTag, cerr := dirContainsOnlyOptionalName(lr, bridgeDirTagName)
	closeReadOnly(lr)
	if cerr != nil || !onlyTag {
		if cerr != nil {
			log.Printf("olympus-whatsapp-bridge: check kept history leaf %s: %v", leaf, cerr)
			status.recordError()
		}
		return false
	}
	if rmErr := removeBridgeOwned(stateDir, removeLeafTree, historyPendingRel, leaf, nil); rmErr != nil {
		log.Printf("olympus-whatsapp-bridge: remove empty history leaf %s: %v", leaf, rmErr)
		status.recordError()
		return false
	}
	return true
}

// enqueueWait spools a record without dropping it: history, snapshot name
// replay, and waiting media run off the live event loop, so they may wait for
// queue room. Scope was already checked where the record was made (Ruling 1).
func (w *spoolWriter) enqueueWait(rec spoolRecord) {
	w.records <- rec
}

// keepHistoryForCapture configures manual history download on client so the
// SDK never auto-downloads or deletes provider history blobs, and keeps every
// incoming HistorySyncNotification under spool/.history-pending/. When onKept
// is non-nil (capture mode), it notifies the single history drain worker.
func keepHistoryForCapture(client providerClient, stateDir, runLeaf string, onWrite func(string), onKept func(), onErr func()) {
	var mu sync.Mutex
	var histLeaf string
	client.SetManualHistorySyncDownload(true)
	client.AddEventHandler(func(raw any) {
		evt, ok := raw.(*events.Message)
		if !ok {
			return
		}
		if notif := historySyncNotificationOf(evt); notif != nil {
			mu.Lock()
			updatedLeaf, err := keepHistorySyncNotificationWith(stateDir, runLeaf, histLeaf, string(evt.Info.ID), notif, onWrite)
			if updatedLeaf != "" {
				histLeaf = updatedLeaf
			}
			mu.Unlock()
			if err != nil {
				log.Printf("olympus-whatsapp-bridge: could not keep a history sync for capture: %v", err)
				if onErr != nil {
					onErr()
				}
				return
			}
			if onKept != nil {
				onKept()
			}
		}
	})
}
