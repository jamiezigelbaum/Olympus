package main

// Pairing's history sync (#852). WhatsApp sends a newly linked device recent
// history as history-sync notifications. Their blobs are deleted from the
// server once downloaded, so a notification nobody handles is history lost.
//
// - The capture daemon turns each HistorySync event into spool lines for the
//   chats the owner allowed, exactly like live messages.
// - The pair-only run exits seconds after pairing, before the owner has chosen
//   chats. It downloads nothing: it stages each notification in its run leaf
//   under spool/.tmp/<leaf>/ and moves it into a tagged leaf under
//   history-pending/<leaf>/; capture drains each leaf one notification at a
//   time under the owner's chat scope and removes the leaf whole when empty
//   or a week old.

import (
	"context"
	"errors"
	"log"
	"os"
	"path/filepath"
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
	historyPendingDir = "history-pending"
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

func spoolHistorySync(ctx context.Context, client providerClient, audioStore *audioMediaStore, writer *spoolWriter, allowed map[string]struct{}, data *waHistorySync.HistorySync) {
	var onGroupName func(types.JID, string)
	if writer != nil {
		if cache := groupNamesFor(ctx, client, helperDirOf(writer.spoolDir)); cache != nil {
			onGroupName = cache.remember
		}
	}
	lookups := lookupsFromClient(ctx, client, historySyncLIDLookup(data))
	n := captureHistorySyncNamed(data, allowed, communityLookupFor(ctx, client), onGroupName, clientHistoryParser(client),
		func(evt *events.Message) (spoolRecord, bool) { return buildSpoolRecord(ctx, lookups, audioStore, evt) },
		writer.enqueueWait)
	log.Printf("olympus-whatsapp-bridge: history sync (%s, chunk %d): %d messages from allowed chats", data.GetSyncType(), data.GetChunkOrder(), n)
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

// ensureHistoryPendingLeaf returns the one tagged leaf under history-pending/,
// reusing an existing leaf when present or creating one otherwise (Ruling 2).
func ensureHistoryPendingLeaf(stateDir string) (string, error) {
	parent, err := ensureTaggedParent(stateDir, historyPendingRel...)
	if err != nil {
		return "", err
	}
	var existing string
	err = forEachRootDirName(parent, func(name string) error {
		if existing == "" && isTaggedLeafDir(parent, name) {
			existing = name
		}
		return nil
	})
	_ = parent.Close()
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
// history-pending/<histLeaf>/ via replaceBridgeOwned.
func keepHistorySyncNotificationWith(stateDir, runLeaf, histLeaf, messageID string, notif *waE2E.HistorySyncNotification, onWrite func(string)) (string, error) {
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
			_ = removeBridgeOwned(stateDir, removeLeafTree, spoolTmpRel, useRunLeaf, nil)
		}()
	}
	leafRoot, err := openTaggedLeaf(stateDir, spoolTmpRel, useRunLeaf)
	if err != nil {
		return histLeaf, err
	}
	defer leafRoot.Close()
	histStage, err := ensureSubdirInLeaf(leafRoot, "history")
	if err != nil {
		return histLeaf, err
	}
	defer histStage.Close()

	name := safeHistoryFileName(messageID)
	suffix, err := randomHex(8)
	if err != nil {
		return histLeaf, err
	}
	tmpName := name + "." + suffix + ".tmp"
	renamed := false
	defer func() {
		if !renamed {
			_ = removeBridgeOwned(stateDir, removeFileInLeaf, spoolTmpRel, useRunLeaf, []string{"history", tmpName})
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
	syncDir(filepath.Join(stateDir, historyPendingDir, useHistLeaf))
	return useHistLeaf, nil
}

// moveStagedHistoryFromLeaf moves any whole protobuf notification left inside
// an earlier run leaf's history/ directory into the tagged leaf under
// history-pending/ before the earlier run leaf is removed whole.
func moveStagedHistoryFromLeaf(stateDir, oldLeaf string) error {
	leafRoot, err := openTaggedLeaf(stateDir, spoolTmpRel, oldLeaf)
	if err != nil {
		return nil
	}
	defer leafRoot.Close()
	stageRoot, err := openNoFollowDir(leafRoot, "history")
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	defer stageRoot.Close()
	stateRoot, err := openHelperDirRoot(stateDir)
	if err != nil {
		return err
	}
	defer stateRoot.Close()

	var histLeaf string
	err = forEachRootDirName(stageRoot, func(name string) error {
		info, lerr := stageRoot.Lstat(name)
		if lerr != nil || info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
			return nil
		}
		raw, rerr := stageRoot.ReadFile(name)
		var notif waE2E.HistorySyncNotification
		if rerr != nil || len(raw) == 0 || proto.Unmarshal(raw, &notif) != nil ||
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
		_ = renameToNewInRoot(stateRoot, srcRel, dstRel)
		return nil
	})
	if histLeaf != "" {
		syncDir(filepath.Join(stateDir, historyPendingDir, histLeaf))
	}
	return err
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

// drainKeptHistory drains every tagged leaf under history-pending/ one
// notification at a time (never building a list of decoded notifications) and
// removes each leaf whole when empty or a week old.
func drainKeptHistory(ctx context.Context, client providerClient, audioStore *audioMediaStore, writer *spoolWriter, allowed map[string]struct{}, stateDir string) {
	drainKeptHistoryWith(
		ctx,
		stateDir,
		func(ctx context.Context, notif *waE2E.HistorySyncNotification) (*waHistorySync.HistorySync, error) {
			return client.DownloadHistorySync(ctx, notif, false)
		},
		func(ctx context.Context, notif *waE2E.HistorySyncNotification) {
			if notif.InitialHistBootstrapInlinePayload == nil {
				_ = client.DeleteMedia(ctx, whatsmeow.MediaHistory, notif.GetDirectPath(), notif.GetFileEncSHA256(), notif.GetEncHandle())
			}
		},
		func(data *waHistorySync.HistorySync) {
			spoolHistorySync(ctx, client, audioStore, writer, allowed, data)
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
	now := time.Now()
	for {
		parent, err := openTaggedParent(stateDir, historyPendingRel...)
		if err != nil {
			return
		}
		var page []string
		_ = forEachRootDirName(parent, func(name string) error {
			if len(page) < dirScanPageSize && isTaggedLeafDir(parent, name) {
				page = append(page, name)
			}
			return nil
		})
		_ = parent.Close()
		if len(page) == 0 {
			return
		}
		removedAny := false
		for _, leaf := range page {
			if drainHistoryLeaf(ctx, stateDir, leaf, now, download, deleteMedia, spool) {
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
	download func(context.Context, *waE2E.HistorySyncNotification) (*waHistorySync.HistorySync, error),
	deleteMedia func(context.Context, *waE2E.HistorySyncNotification),
	spool func(*waHistorySync.HistorySync),
) bool {
	parentRoot, err := openTaggedParent(stateDir, historyPendingDir)
	if err != nil {
		return false
	}
	leafInfo, lerr := parentRoot.Lstat(leaf)
	_ = parentRoot.Close()
	if lerr != nil {
		return false
	}
	leafExpired := now.Sub(leafInfo.ModTime()) > historyPendingMaxAge
	leafRoot, err := openTaggedLeaf(stateDir, historyPendingRel, leaf)
	if err != nil {
		return false
	}
	anyKept := false
	_ = forEachRootDirName(leafRoot, func(name string) error {
		if name == bridgeDirTagName {
			return nil
		}
		info, err := leafRoot.Lstat(name)
		if err != nil || info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
			return nil
		}
		data, err := leafRoot.ReadFile(name)
		var notif waE2E.HistorySyncNotification
		if err != nil || proto.Unmarshal(data, &notif) != nil {
			_ = removeBridgeOwned(stateDir, removeFileInLeaf, historyPendingRel, leaf, []string{name})
			return nil
		}
		decoded, err := download(ctx, &notif)
		if err != nil {
			log.Printf("olympus-whatsapp-bridge: kept history sync could not be read yet (%v)", err)
			if now.Sub(info.ModTime()) > historyPendingMaxAge {
				_ = removeBridgeOwned(stateDir, removeFileInLeaf, historyPendingRel, leaf, []string{name})
			} else {
				anyKept = true
			}
			return nil
		}
		if spool != nil {
			spool(decoded)
		}
		if deleteMedia != nil {
			deleteMedia(ctx, &notif)
		}
		_ = removeBridgeOwned(stateDir, removeFileInLeaf, historyPendingRel, leaf, []string{name})
		return nil
	})
	_ = leafRoot.Close()
	if !anyKept || leafExpired {
		return removeBridgeOwned(stateDir, removeLeafTree, historyPendingRel, leaf, nil) == nil
	}
	return false
}

// enqueueWait spools a record without dropping it: history, snapshot name
// replay, and waiting media run off the live event loop, so they may wait for
// queue room. Scope was already checked where the record was made (Ruling 1).
func (w *spoolWriter) enqueueWait(rec spoolRecord) {
	w.records <- rec
}

// keepHistoryForCapture makes a short-lived connection (pairing, listing
// chats) keep history-sync notifications instead of downloading and deleting
// their blobs, which would lose that history before capture runs.
func keepHistoryForCapture(client providerClient, stateDir, runLeaf string, onWrite func(string)) {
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
				log.Printf("olympus-whatsapp-bridge: could not keep a history sync for capture (%v)", err)
			}
		}
	})
}
