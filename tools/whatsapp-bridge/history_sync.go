package main

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"hash/crc32"
	"log"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync/atomic"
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
	historyPendingMaxAge  = 7 * 24 * time.Hour
	historyFrameMagic     = "OLYH\x01"
	historyFrameHeaderLen = len(historyFrameMagic) + 8
)

var (
	historyInboxSeq        atomic.Uint64
	errHistoryScopeUnknown = errors.New("history_scope_lookup_failed")
	errHistoryFrameInvalid = errors.New("history_frame_invalid")
)

type historyMessageParser func(chat types.JID, msg *waHistorySync.HistorySyncMsg) (*events.Message, bool)

func clientHistoryParser(client providerClient) historyMessageParser {
	return func(chat types.JID, msg *waHistorySync.HistorySyncMsg) (*events.Message, bool) {
		if web := msg.GetMessage(); web != nil {
			evt, err := client.ParseWebMessage(chat, web)
			return evt, err == nil && evt != nil
		}
		return nil, false
	}
}
func captureHistorySync(data *waHistorySync.HistorySync, allowed map[string]struct{}, isCommunity communityLookup, parse historyMessageParser, record func(*events.Message) (spoolRecord, bool), spool func(spoolRecord)) int {
	return captureHistorySyncNamed(data, allowed, isCommunity, nil, parse, record, spool)
}
func captureHistorySyncNamed(data *waHistorySync.HistorySync, allowed map[string]struct{}, isCommunity communityLookup, onGroupName func(types.JID, string), parse historyMessageParser, record func(*events.Message) (spoolRecord, bool), spool func(spoolRecord)) int {
	spooled := 0
	for _, conv := range data.GetConversations() {
		chat, err := types.ParseJID(conv.GetID())
		if err != nil || chat.IsEmpty() || !captureAllowed(chat, allowed, isCommunity) {
			continue
		}
		walkHistoryConv(chat, conv, onGroupName, parse, func(evt *events.Message) error {
			if rec, ok := record(evt); ok {
				spool(rec)
				spooled++
			}
			return nil
		})
	}
	return spooled
}
func walkHistoryConv(chat types.JID, conv *waHistorySync.Conversation, onGroupName func(types.JID, string), parse historyMessageParser, onEvt func(*events.Message) error) {
	if onGroupName != nil && chat.Server == types.GroupServer {
		if name := strings.TrimSpace(conv.GetName()); name != "" {
			onGroupName(chat, name)
		}
	}
	convAlt := historyConversationAltJID(chat, conv)
	for _, msg := range conv.GetMessages() {
		if evt, ok := parse(chat, msg); ok {
			applyHistoryConvAlt(evt, convAlt)
			if onEvt(evt) != nil {
				return
			}
		}
	}
}
func applyHistoryConvAlt(evt *events.Message, convAlt types.JID) {
	if convAlt.IsEmpty() {
		return
	}
	if evt.Info.RecipientAlt.IsEmpty() && isCounterpartUserJID(evt.Info.Chat, convAlt) {
		evt.Info.RecipientAlt = convAlt
	}
	if !evt.Info.IsFromMe && evt.Info.SenderAlt.IsEmpty() && isCounterpartUserJID(evt.Info.Sender, convAlt) {
		evt.Info.SenderAlt = convAlt
	}
}

func spoolHistorySync(ctx context.Context, client providerClient, audioStore *audioMediaStore, writer *spoolWriter, allowed map[string]struct{}, data *waHistorySync.HistorySync) (int, error) {
	isCommunity := communityLookupFor(ctx, client)
	type approvedConv struct {
		chat types.JID
		conv *waHistorySync.Conversation
	}
	var approved []approvedConv
	for _, conv := range data.GetConversations() {
		chat, err := types.ParseJID(conv.GetID())
		if err != nil || chat.IsEmpty() {
			continue
		}
		switch decideCaptureScope(chat, allowed, isCommunity) {
		case scopeUnknown:
			return 0, errHistoryScopeUnknown
		case scopeYes:
			approved = append(approved, approvedConv{chat, conv})
		}
	}
	var onGroupName func(types.JID, string)
	if writer != nil {
		if cache := groupNamesFor(ctx, client, helperDirOf(writer.spoolDir)); cache != nil {
			onGroupName = cache.remember
		}
	}
	lookups, parse := lookupsFromClient(ctx, client, historySyncLIDLookup(data)), clientHistoryParser(client)
	var batch []spoolRecord
	spooled := 0
	flush := func() error {
		if len(batch) == 0 {
			return nil
		}
		err := writer.writeBatch(batch)
		batch = batch[:0]
		return err
	}
	for _, item := range approved {
		var loopErr error
		walkHistoryConv(item.chat, item.conv, onGroupName, parse, func(evt *events.Message) error {
			if ctx.Err() != nil {
				loopErr = ctx.Err()
				return loopErr
			}
			rec, ok, err := buildSpoolRecordStrict(ctx, lookups, audioStore, evt)
			if err != nil {
				loopErr = err
				return err
			}
			if !ok {
				return nil
			}
			batch = append(batch, rec)
			spooled++
			if len(batch) >= spoolQueueSize {
				loopErr = flush()
				return loopErr
			}
			return nil
		})
		if loopErr != nil {
			return spooled, loopErr
		}
		if ctx.Err() != nil {
			return spooled, ctx.Err()
		}
	}
	if err := flush(); err != nil {
		return spooled, err
	}
	log.Printf("olympus-whatsapp-bridge: history sync (%s, chunk %d): %d messages from allowed chats", data.GetSyncType(), data.GetChunkOrder(), spooled)
	return spooled, nil
}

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

func encodeHistoryFrame(notif *waE2E.HistorySyncNotification) ([]byte, error) {
	payload, err := proto.Marshal(notif)
	if err != nil {
		return nil, err
	}
	frame := make([]byte, historyFrameHeaderLen+len(payload))
	copy(frame, historyFrameMagic)
	binary.BigEndian.PutUint32(frame[len(historyFrameMagic):len(historyFrameMagic)+4], uint32(len(payload)))
	binary.BigEndian.PutUint32(frame[len(historyFrameMagic)+4:historyFrameHeaderLen], crc32.ChecksumIEEE(payload))
	copy(frame[historyFrameHeaderLen:], payload)
	return frame, nil
}
func decodeHistoryFrame(raw []byte) (*waE2E.HistorySyncNotification, error) {
	if len(raw) < historyFrameHeaderLen || string(raw[:len(historyFrameMagic)]) != historyFrameMagic {
		return nil, errHistoryFrameInvalid
	}
	wantLen := binary.BigEndian.Uint32(raw[len(historyFrameMagic) : len(historyFrameMagic)+4])
	wantCRC := binary.BigEndian.Uint32(raw[len(historyFrameMagic)+4 : historyFrameHeaderLen])
	payload := raw[historyFrameHeaderLen:]
	if uint32(len(payload)) != wantLen || crc32.ChecksumIEEE(payload) != wantCRC {
		return nil, errHistoryFrameInvalid
	}
	var notif waE2E.HistorySyncNotification
	if err := proto.Unmarshal(payload, &notif); err != nil {
		return nil, err
	}
	return &notif, nil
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
func permanentHistoryBlobGone(err error) bool {
	var httpErr whatsmeow.DownloadHTTPError
	if errors.As(err, &httpErr) && httpErr.Response != nil &&
		(httpErr.Response.StatusCode == 403 || httpErr.Response.StatusCode == 404 || httpErr.Response.StatusCode == 410) {
		return true
	}
	return errors.Is(err, whatsmeow.ErrMediaNotAvailableOnPhone) || errors.Is(err, whatsmeow.ErrNoURLPresent)
}

func keepHistorySyncNotification(stateDir, messageID string, notif *waE2E.HistorySyncNotification) error {
	return keepHistorySyncNotificationWith(stateDir, "", messageID, notif, nil)
}
func keepHistorySyncNotificationWith(stateDir, runLeaf, messageID string, notif *waE2E.HistorySyncNotification, onWrite func(string)) (retErr error) {
	frame, err := encodeHistoryFrame(notif)
	if err != nil {
		return err
	}
	useRunLeaf, leafRoot, releaseLeaf, err := openOrCreateRunLeaf(stateDir, runLeaf)
	if err != nil {
		return err
	}
	defer func() {
		if cerr := releaseLeaf(); cerr != nil && retErr == nil {
			retErr = cerr
		}
	}()
	histStage, err := ensureSubdirInLeaf(leafRoot, "history")
	if err != nil {
		return err
	}
	defer closeReadOnly(histStage)
	suffix, err := randomHex(8)
	if err != nil {
		return err
	}
	finalName := fmt.Sprintf("%020d-%06d-%s", time.Now().UTC().UnixNano(), historyInboxSeq.Add(1), safeHistoryFileName(messageID))
	tmpName, renamed := suffix+".tmp", false
	defer func() {
		if !renamed {
			if cerr := removeBridgeOwned(stateDir, removeFileInLeaf, spoolTmpRel, useRunLeaf, []string{"history", tmpName}); cerr != nil {
				log.Printf("olympus-whatsapp-bridge: cleanup staged history %s: %v", tmpName, cerr)
			}
		}
	}()
	if err := writePrivateFile(histStage, tmpName, frame); err != nil {
		return err
	}
	if onWrite != nil {
		onWrite("history_staging")
	}
	inboxRoot, err := ensureTaggedParent(stateDir, historyPendingRel...)
	if err != nil {
		return err
	}
	closeReadOnly(inboxRoot)
	stateRoot, err := openHelperDirRoot(stateDir)
	if err != nil {
		return err
	}
	defer closeReadOnly(stateRoot)
	srcRel := spoolDirName + "/" + spoolTmpDirName + "/" + useRunLeaf + "/history/" + tmpName
	if err := renameToNewInRoot(stateRoot, srcRel, historyPendingDir+"/"+finalName); err != nil {
		return err
	}
	renamed = true
	return syncDir(filepath.Join(stateDir, spoolDirName, historyPendingDirName))
}

func drainKeptHistory(ctx context.Context, client providerClient, audioStore *audioMediaStore, writer *spoolWriter, allowed map[string]struct{}, stateDir string) {
	var status *captureStatus
	if writer != nil {
		status = writer.status
	}
	drainKeptHistoryLoop(ctx, stateDir, status,
		func(ctx context.Context, notif *waE2E.HistorySyncNotification) (*waHistorySync.HistorySync, error) {
			return client.DownloadHistorySync(ctx, notif, false)
		},
		func(ctx context.Context, notif *waE2E.HistorySyncNotification) {
			if len(notif.GetInitialHistBootstrapInlinePayload()) == 0 && notif.GetDirectPath() != "" {
				if err := client.DeleteMedia(ctx, whatsmeow.MediaHistory, notif.GetDirectPath(), notif.GetFileEncSHA256(), notif.GetEncHandle()); err != nil {
					log.Print("olympus-whatsapp-bridge: delete_provider_history_failed")
					status.recordError()
				}
			}
		},
		func(decoded *waHistorySync.HistorySync) error {
			_, err := spoolHistorySync(ctx, client, audioStore, writer, allowed, decoded)
			return err
		},
	)
}

func drainKeptHistoryWith(ctx context.Context, stateDir string, download func(context.Context, *waE2E.HistorySyncNotification) (*waHistorySync.HistorySync, error), deleteMedia func(context.Context, *waE2E.HistorySyncNotification), spool func(*waHistorySync.HistorySync)) {
	drainKeptHistoryLoop(ctx, stateDir, nil, download, deleteMedia, func(decoded *waHistorySync.HistorySync) error {
		if spool != nil {
			spool(decoded)
		}
		return nil
	})
}

func drainKeptHistoryLoop(ctx context.Context, stateDir string, status *captureStatus, download func(context.Context, *waE2E.HistorySyncNotification) (*waHistorySync.HistorySync, error), deleteMedia func(context.Context, *waE2E.HistorySyncNotification), deliver func(*waHistorySync.HistorySync) error) {
	now := time.Now()
	report := func(code string, err error) {
		log.Printf("olympus-whatsapp-bridge: %s%s", code, safeErrDetail(err))
		status.recordError()
	}
	for ctx.Err() == nil {
		inboxRoot, err := openTaggedParent(stateDir, historyPendingRel...)
		if err != nil {
			if !errors.Is(err, os.ErrNotExist) {
				report("history_inbox_open_failed", err)
			}
			return
		}
		var page []string
		err = forEachRootDirName(inboxRoot, func(name string) error {
			if !strings.HasPrefix(name, ".") && len(page) < dirScanPageSize {
				page = append(page, name)
			}
			return nil
		})
		closeReadOnly(inboxRoot)
		if err != nil {
			report("history_inbox_scan_failed", err)
			return
		}
		if len(page) == 0 {
			return
		}
		sort.Strings(page)
		progressed := false
		for _, name := range page {
			if ctx.Err() != nil {
				return
			}
			ir, oerr := openTaggedParent(stateDir, historyPendingRel...)
			if oerr != nil {
				if !errors.Is(oerr, os.ErrNotExist) {
					report("history_inbox_open_failed", oerr)
				}
				return
			}
			info, lerr := ir.Lstat(name)
			if lerr != nil || !isRegular(info) {
				closeReadOnly(ir)
				if lerr == nil || errors.Is(lerr, os.ErrNotExist) {
					continue
				}
				report("history_inbox_stat_failed", lerr)
				return
			}
			raw, rerr := ir.ReadFile(name)
			closeReadOnly(ir)
			if rerr != nil {
				if errors.Is(rerr, os.ErrNotExist) {
					continue
				}
				report("history_inbox_read_failed", rerr)
				return
			}
			notif, uerr := decodeHistoryFrame(raw)
			if uerr != nil {
				report("history_inbox_decode_failed", nil)
				return
			}
			decoded, derr := download(ctx, notif)
			if derr != nil {
				report("history_download_failed", derr)
				if permanentHistoryBlobGone(derr) || now.Sub(info.ModTime()) > historyPendingMaxAge {
					if rmErr := removeBridgeOwned(stateDir, removeInboxFile, historyPendingRel, "", []string{name}); rmErr != nil {
						log.Printf("olympus-whatsapp-bridge: history_inbox_remove_failed%s", safeErrDetail(rmErr))
						return
					}
					status.recordExpiredHistory()
					progressed = true
					continue
				}
				return
			}
			if err := deliver(decoded); err != nil {
				report("history_deliver_failed", err)
				return
			}
			if rmErr := removeBridgeOwned(stateDir, removeInboxFile, historyPendingRel, "", []string{name}); rmErr != nil {
				report("history_inbox_remove_failed", rmErr)
				return
			}
			progressed = true
			if deleteMedia != nil {
				deleteMedia(ctx, notif)
			}
		}
		if !progressed {
			return
		}
	}
}

func keepHistoryForCapture(ctx context.Context, client providerClient, stateDir, runLeaf string, onWrite func(string), onKept func(), onErr func()) {
	client.SetManualHistorySyncDownload(true)
	client.SetDisableManualHistorySyncReceipt(true)
	client.AddEventHandlerWithSuccessStatus(func(raw any) bool {
		evt, ok := raw.(*events.Message)
		if !ok {
			return true
		}
		notif := historySyncNotificationOf(evt)
		if notif == nil {
			return true
		}
		if err := keepHistorySyncNotificationWith(stateDir, runLeaf, string(evt.Info.ID), notif, onWrite); err != nil {
			log.Printf("olympus-whatsapp-bridge: history_inbox_write_failed%s", safeErrDetail(err))
			if onErr != nil {
				onErr()
			}
			return false
		}
		if err := client.SendProtocolMessageReceipt(ctx, evt.Info.ID, types.ReceiptTypeHistorySync); err != nil {
			log.Print("olympus-whatsapp-bridge: history_receipt_failed")
			if onErr != nil {
				onErr()
			}
		}
		if onKept != nil {
			onKept()
		}
		return true
	})
}
