package main

import (
	"context"
	"log"
	"strings"
	"time"

	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/proto/waHistorySync"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
)

const (
	// spoolRecordVersion distinguishes records emitted by this bridge (2) from
	// older unversioned spools (absent / 1), so readers can tell "no quote /
	// not forwarded / not an edit" from "not recorded".
	spoolRecordVersion = 2

	altSourceMessage   = "message"
	altSourceBridgeMap = "bridge_map"
)

type lidReverseLookup interface {
	GetLIDForPN(ctx context.Context, pn types.JID) (types.JID, error)
}

// recordLookups holds the read-only local lookups used by buildSpoolRecord.
// Live capture fills it from whatsmeow.Client; history sync chains an in-memory
// overlay of the blob's PN<->LID mappings without touching the session store.
type recordLookups struct {
	contacts  contactLookup
	lids      lidLookup
	extraLIDs lidLookup
	groupName func(types.JID) string
	ownPN     types.JID
	ownLID    types.JID
}

func lookupsFromClient(ctx context.Context, client providerClient, extraLIDs lidLookup) recordLookups {
	l := recordLookups{extraLIDs: extraLIDs}
	if client == nil {
		return l
	}
	l.groupName = func(chat types.JID) string {
		if cache := groupNamesFor(ctx, client, ""); cache != nil {
			return cache.nameFor(chat)
		}
		return ""
	}
	l.contacts = client.Contacts()
	l.lids = client.LIDs()
	l.ownPN = client.OwnPN().ToNonAD()
	l.ownLID = client.OwnLID().ToNonAD()
	return l
}

func (l recordLookups) isOwn(jid types.JID) bool {
	j := jid.ToNonAD()
	if j.User == "" {
		return false
	}
	if l.ownLID.User != "" && j.User == l.ownLID.User && j.Server == l.ownLID.Server {
		return true
	}
	return l.ownPN.User != "" && j.User == l.ownPN.User && j.Server == l.ownPN.Server
}

func (l recordLookups) counterpart(ctx context.Context, jid types.JID) (types.JID, bool) {
	p := jid.ToNonAD()
	if !isOneToOneUserJID(p) {
		return types.JID{}, false
	}
	if l.ownPN.User != "" && l.ownLID.User != "" {
		if p == l.ownPN {
			return l.ownLID, true
		}
		if p == l.ownLID {
			return l.ownPN, true
		}
	}
	for _, store := range []lidLookup{l.lids, l.extraLIDs} {
		if store == nil {
			continue
		}
		if p.Server == types.HiddenUserServer {
			pn, err := store.GetPNForLID(ctx, p)
			if err != nil {
				log.Printf("olympus-whatsapp-bridge: lookup PN for LID: %v", err)
			} else if isCounterpartUserJID(p, pn) {
				return pn.ToNonAD(), true
			}
		} else if rev, ok := store.(lidReverseLookup); ok {
			lid, err := rev.GetLIDForPN(ctx, p)
			if err != nil {
				log.Printf("olympus-whatsapp-bridge: lookup LID for PN: %v", err)
			} else if isCounterpartUserJID(p, lid) {
				return lid.ToNonAD(), true
			}
		}
	}
	return types.JID{}, false
}

func (l recordLookups) chatName(ctx context.Context, chat types.JID) string {
	if chat.Server == types.GroupServer {
		if l.groupName != nil {
			return l.groupName(chat)
		}
		return ""
	}
	return chatDisplayNameFromStores(ctx, l.contacts, l.combinedLIDs(), chat)
}

func (l recordLookups) savedName(ctx context.Context, sender types.JID) string {
	return savedNameFromStores(ctx, l.contacts, l.combinedLIDs(), sender)
}

func (l recordLookups) mentionName(ctx context.Context, jid types.JID) string {
	if l.isOwn(jid) {
		return "you"
	}
	contactJID := jid.ToNonAD()
	if contactJID.Server == types.HiddenUserServer {
		if pn, ok := l.counterpart(ctx, contactJID); ok {
			contactJID = pn
		}
	}
	if contactJID.Server == types.DefaultUserServer && l.contacts != nil {
		if contact, err := l.contacts.GetContact(ctx, contactJID); err == nil && contact.Found {
			return contactInfoDisplayName(contact)
		}
	}
	return ""
}

func (l recordLookups) combinedLIDs() lidLookup {
	if l.lids != nil && l.extraLIDs != nil {
		return chainedLIDLookup{primary: l.lids, fallback: l.extraLIDs}
	}
	if l.lids != nil {
		return l.lids
	}
	return l.extraLIDs
}

type chainedLIDLookup struct {
	primary  lidLookup
	fallback lidLookup
}

func (c chainedLIDLookup) GetPNForLID(ctx context.Context, lid types.JID) (types.JID, error) {
	if pn, err := c.primary.GetPNForLID(ctx, lid); err == nil && !pn.IsEmpty() {
		return pn, nil
	}
	return c.fallback.GetPNForLID(ctx, lid)
}

type memoryLIDMap struct {
	lidToPN map[types.JID]types.JID
	pnToLID map[types.JID]types.JID
}

func (m *memoryLIDMap) add(a, b types.JID) {
	na, nb := a.ToNonAD(), b.ToNonAD()
	if !isCounterpartUserJID(na, nb) {
		return
	}
	if na.Server == types.HiddenUserServer {
		m.lidToPN[na] = nb
		m.pnToLID[nb] = na
	} else {
		m.lidToPN[nb] = na
		m.pnToLID[na] = nb
	}
}

func (m *memoryLIDMap) GetPNForLID(_ context.Context, lid types.JID) (types.JID, error) {
	return m.lidToPN[lid.ToNonAD()], nil
}

func (m *memoryLIDMap) GetLIDForPN(_ context.Context, pn types.JID) (types.JID, error) {
	return m.pnToLID[pn.ToNonAD()], nil
}

// historySyncLIDLookup builds a read-only in-memory LID<->PN index from one
// HistorySync blob's PhoneNumberToLidMappings and 1:1 conversation headers.
func historySyncLIDLookup(data *waHistorySync.HistorySync) lidLookup {
	if data == nil {
		return nil
	}
	m := &memoryLIDMap{
		lidToPN: map[types.JID]types.JID{},
		pnToLID: map[types.JID]types.JID{},
	}
	for _, entry := range data.GetPhoneNumberToLidMappings() {
		pn, err1 := types.ParseJID(entry.GetPnJID())
		lid, err2 := types.ParseJID(entry.GetLidJID())
		if err1 == nil && err2 == nil {
			m.add(lid, pn)
		}
	}
	for _, conv := range data.GetConversations() {
		chat, err := types.ParseJID(conv.GetID())
		if err != nil || !isOneToOneUserJID(chat) {
			continue
		}
		if alt := historyConversationAltJID(chat, conv); !alt.IsEmpty() {
			m.add(chat, alt)
		}
	}
	if len(m.lidToPN) == 0 {
		return nil
	}
	return m
}

func historyConversationAltJID(chat types.JID, conv *waHistorySync.Conversation) types.JID {
	if conv == nil || !isOneToOneUserJID(chat) {
		return types.JID{}
	}
	p := chat.ToNonAD()
	for _, raw := range []string{conv.GetPnJID(), conv.GetLidJID()} {
		if raw == "" {
			continue
		}
		cand, err := types.ParseJID(raw)
		if err == nil && isCounterpartUserJID(p, cand) {
			return cand.ToNonAD()
		}
	}
	return types.JID{}
}

// buildSpoolRecord is the ONE function that turns a whatsmeow *events.Message
// into a spoolRecord, used by both live capture and history sync.
func buildSpoolRecord(
	ctx context.Context,
	lookups recordLookups,
	audioStore *audioMediaStore,
	evt *events.Message,
) (spoolRecord, bool) {
	if evt == nil {
		return spoolRecord{}, false
	}
	payloadMsg, editedTargetID, eventID, isEdit := unwrapEditPayload(evt)
	if payloadMsg == nil {
		return spoolRecord{}, false
	}
	text, mediaType, ok := classifyPayload(payloadMsg)
	if !ok {
		return spoolRecord{}, false
	}
	if isEdit {
		mediaType = ""
	}
	text, mentions := resolveMessageMentionsWithLookups(ctx, lookups, payloadMsg, text)
	info := evt.Info
	if info.IsFromMe && !isOneToOneUserJID(info.Sender.ToNonAD()) {
		if isOneToOneUserJID(lookups.ownPN) {
			info.Sender = lookups.ownPN
		} else if isOneToOneUserJID(lookups.ownLID) {
			info.Sender = lookups.ownLID
		}
	}
	rec := spoolRecord{
		RecordVersion: spoolRecordVersion,
		ID:            eventID,
		ChatJID:       info.Chat.String(),
		ChatName:      lookups.chatName(ctx, info.Chat),
		SenderJID:     info.Sender.String(),
		SenderName:    info.PushName,
		FromMe:        info.IsFromMe,
		SenderContactName: func() string {
			if info.IsFromMe {
				return ""
			}
			return lookups.savedName(ctx, info.Sender)
		}(),
		Timestamp: info.Timestamp.UTC().Format(time.RFC3339),
		Text:      text,
		Mentions:  mentions,
		MediaType: mediaType,
	}
	rec.SenderAltJID, rec.SenderAltSource = resolveSenderAlt(ctx, info, lookups)
	rec.ChatAltJID, rec.ChatAltSource = resolveChatAlt(ctx, info, lookups)
	if isEdit {
		rec.MessageKind = "edit"
		rec.EditedTargetID = editedTargetID
	}
	ci := messageContextInfo(payloadMsg)
	rec.applyQuote(ctx, info, ci, lookups)
	rec.applyForward(ci)
	rec.applyLinkPreview(payloadMsg.GetExtendedTextMessage())
	if !isEdit {
		rec.applyReaction(payloadMsg.GetReactionMessage())
		var waitingMedia capturableMedia
		var waitingSeconds uint32
		if audio := payloadMsg.GetAudioMessage(); audio != nil {
			res := audioStore.capture(ctx, rec.ChatJID, rec.ID, audio)
			rec.applyAudioCapture(res)
			if res.DownloadStatus == mediaWaitingStatus {
				waitingMedia, waitingSeconds = audio, audio.GetSeconds()
			}
		}
		// Pictures and videos are saved too, whatever their size, so the
		// extraction factory can read them as their message's media.
		if audioStore != nil {
			if image := payloadMsg.GetImageMessage(); image != nil && audioStore.images != nil {
				res := audioStore.images.captureMedia(ctx, rec.ChatJID, rec.ID, image, 0)
				rec.applyAudioCapture(res)
				if res.DownloadStatus == mediaWaitingStatus {
					waitingMedia, waitingSeconds = image, 0
				}
			} else if video := payloadMsg.GetVideoMessage(); video != nil && audioStore.video != nil {
				res := audioStore.video.captureMedia(ctx, rec.ChatJID, rec.ID, video, video.GetSeconds())
				rec.applyAudioCapture(res)
				if res.DownloadStatus == mediaWaitingStatus {
					waitingMedia, waitingSeconds = video, video.GetSeconds()
				}
			} else if note := payloadMsg.GetPtvMessage(); note != nil && audioStore.video != nil {
				res := audioStore.video.captureMedia(ctx, rec.ChatJID, rec.ID, note, note.GetSeconds())
				rec.applyAudioCapture(res)
				if res.DownloadStatus == mediaWaitingStatus {
					waitingMedia, waitingSeconds = note, note.GetSeconds()
				}
			}
		}
		if waitingMedia != nil && audioStore != nil && audioStore.floor != nil {
			if err := audioStore.floor.addWaiting(waitingEntryFor(rec, waitingMedia, waitingSeconds)); err != nil {
				log.Printf("olympus-whatsapp-bridge: persist waiting media entry: %v", err)
				if audioStore.floor.status != nil {
					audioStore.floor.status.recordError()
				}
				return spoolRecord{}, false
			}
		}
	}
	return rec, true
}

func resolveMessageMentionsWithLookups(
	ctx context.Context,
	lookups recordLookups,
	msg *waE2E.Message,
	text string,
) (string, map[string]string) {
	mentionedJIDs := mentionedJIDsFromMessage(msg)
	if len(mentionedJIDs) == 0 || text == "" {
		return text, nil
	}
	return resolveMentionsInText(text, mentionedJIDs, func(jid types.JID) string {
		return lookups.mentionName(ctx, jid)
	})
}

func unwrapEditPayload(evt *events.Message) (payload *waE2E.Message, targetID string, eventID string, isEdit bool) {
	eventID = string(evt.Info.ID)
	if evt.SourceWebMsg != nil && evt.SourceWebMsg.GetKey().GetID() != "" {
		eventID = evt.SourceWebMsg.GetKey().GetID()
	}
	if pm := editProtocolMessage(evt.Message); pm != nil {
		target := sanitizePreviewField(pm.GetKey().GetID(), reactionTargetIDMaxBytes)
		edited := pm.GetEditedMessage()
		if target == "" || edited == nil {
			return nil, "", eventID, true
		}
		return edited, target, eventID, true
	}
	if pm := editProtocolMessage(evt.RawMessage); pm != nil {
		target := sanitizePreviewField(pm.GetKey().GetID(), reactionTargetIDMaxBytes)
		edited := evt.Message
		if edited == nil {
			edited = pm.GetEditedMessage()
		}
		if target == "" || edited == nil {
			return nil, "", eventID, true
		}
		return edited, target, eventID, true
	}
	if evt.IsEdit {
		target := sanitizePreviewField(string(evt.Info.ID), reactionTargetIDMaxBytes)
		if target == "" || evt.Message == nil {
			return nil, "", eventID, true
		}
		return evt.Message, target, eventID, true
	}
	return evt.Message, "", string(evt.Info.ID), false
}

func editProtocolMessage(msg *waE2E.Message) *waE2E.ProtocolMessage {
	if msg == nil {
		return nil
	}
	if inner := msg.GetDeviceSentMessage().GetMessage(); inner != nil {
		msg = inner
	}
	if inner := msg.GetEphemeralMessage().GetMessage(); inner != nil {
		msg = inner
	}
	if inner := msg.GetEditedMessage().GetMessage(); inner != nil {
		msg = inner
	}
	pm := msg.GetProtocolMessage()
	if pm != nil && pm.GetType() == waE2E.ProtocolMessage_MESSAGE_EDIT {
		return pm
	}
	return nil
}

func isOneToOneUserJID(jid types.JID) bool {
	return jid.User != "" && (jid.Server == types.DefaultUserServer || jid.Server == types.HiddenUserServer)
}

func isCounterpartUserJID(a, b types.JID) bool {
	na, nb := a.ToNonAD(), b.ToNonAD()
	if na.User == "" || nb.User == "" {
		return false
	}
	return (na.Server == types.HiddenUserServer && nb.Server == types.DefaultUserServer) ||
		(na.Server == types.DefaultUserServer && nb.Server == types.HiddenUserServer)
}

func resolveCounterpartJID(
	ctx context.Context,
	primary types.JID,
	msgAlts []types.JID,
	lookups recordLookups,
) (string, string) {
	p := primary.ToNonAD()
	if !isOneToOneUserJID(p) {
		return "", ""
	}
	for _, cand := range msgAlts {
		if isCounterpartUserJID(p, cand) {
			return cand.ToNonAD().String(), altSourceMessage
		}
	}
	if mapped, ok := lookups.counterpart(ctx, p); ok && isCounterpartUserJID(p, mapped) {
		return mapped.ToNonAD().String(), altSourceBridgeMap
	}
	return "", ""
}

func resolveSenderAlt(ctx context.Context, info types.MessageInfo, lookups recordLookups) (string, string) {
	var msgAlts []types.JID
	if !info.SenderAlt.IsEmpty() {
		msgAlts = append(msgAlts, info.SenderAlt)
	}
	if !info.IsFromMe && isOneToOneUserJID(info.Chat) {
		msgAlts = append(msgAlts, info.Chat)
		if !info.RecipientAlt.IsEmpty() {
			msgAlts = append(msgAlts, info.RecipientAlt)
		}
	}
	return resolveCounterpartJID(ctx, info.Sender, msgAlts, lookups)
}

func resolveChatAlt(ctx context.Context, info types.MessageInfo, lookups recordLookups) (string, string) {
	if !isOneToOneUserJID(info.Chat) {
		return "", ""
	}
	var msgAlts []types.JID
	if !info.RecipientAlt.IsEmpty() {
		msgAlts = append(msgAlts, info.RecipientAlt)
	}
	if !info.IsFromMe {
		msgAlts = append(msgAlts, info.Sender)
		if !info.SenderAlt.IsEmpty() {
			msgAlts = append(msgAlts, info.SenderAlt)
		}
	}
	return resolveCounterpartJID(ctx, info.Chat, msgAlts, lookups)
}

func (rec *spoolRecord) applyQuote(
	ctx context.Context,
	info types.MessageInfo,
	ci *waE2E.ContextInfo,
	lookups recordLookups,
) {
	if ci == nil {
		return
	}
	stanzaID := sanitizePreviewField(ci.GetStanzaID(), reactionTargetIDMaxBytes)
	if stanzaID == "" {
		return
	}
	// Never read or emit ci.GetQuotedMessage(): a quoted Secure message must
	// not ride inside a Private reply.
	rec.QuotedMessageID = stanzaID
	rawAuthor := strings.TrimSpace(ci.GetParticipant())
	if rawAuthor == "" {
		return
	}
	author, err := types.ParseJID(rawAuthor)
	if err != nil || author.IsEmpty() || author.User == "" {
		return
	}
	author = author.ToNonAD()
	rec.QuotedAuthorJID = author.String()
	var msgAlts []types.JID
	if author == info.Sender.ToNonAD() {
		if !info.SenderAlt.IsEmpty() {
			msgAlts = append(msgAlts, info.SenderAlt)
		}
		if !info.IsFromMe && isOneToOneUserJID(info.Chat) {
			msgAlts = append(msgAlts, info.Chat)
			if !info.RecipientAlt.IsEmpty() {
				msgAlts = append(msgAlts, info.RecipientAlt)
			}
		}
	} else if isOneToOneUserJID(info.Chat) && author == info.Chat.ToNonAD() {
		if !info.RecipientAlt.IsEmpty() {
			msgAlts = append(msgAlts, info.RecipientAlt)
		}
		if !info.IsFromMe {
			msgAlts = append(msgAlts, info.Sender)
			if !info.SenderAlt.IsEmpty() {
				msgAlts = append(msgAlts, info.SenderAlt)
			}
		}
	}
	rec.QuotedAuthorAltJID, rec.QuotedAuthorAltSource = resolveCounterpartJID(ctx, author, msgAlts, lookups)
}

func (rec *spoolRecord) applyForward(ci *waE2E.ContextInfo) {
	if ci == nil {
		return
	}
	nl := ci.GetForwardedNewsletterMessageInfo()
	if !ci.GetIsForwarded() && ci.GetForwardingScore() == 0 && nl == nil {
		return
	}
	rec.Forwarded = true
	if nl == nil {
		return
	}
	if jid := sanitizePreviewField(nl.GetNewsletterJID(), reactionTargetChatJIDMaxBytes); jid != "" {
		rec.ForwardedChannelJID = jid
	}
	if name := sanitizePreviewField(nl.GetNewsletterName(), senderContactNameMaxBytes); name != "" {
		rec.ForwardedChannelName = name
	}
}

func messageContextInfo(msg *waE2E.Message) *waE2E.ContextInfo {
	if msg == nil {
		return nil
	}
	switch {
	case msg.GetExtendedTextMessage() != nil:
		return msg.GetExtendedTextMessage().GetContextInfo()
	case msg.GetImageMessage() != nil:
		return msg.GetImageMessage().GetContextInfo()
	case msg.GetVideoMessage() != nil:
		return msg.GetVideoMessage().GetContextInfo()
	case msg.GetPtvMessage() != nil:
		return msg.GetPtvMessage().GetContextInfo()
	case msg.GetAudioMessage() != nil:
		return msg.GetAudioMessage().GetContextInfo()
	case msg.GetDocumentMessage() != nil:
		return msg.GetDocumentMessage().GetContextInfo()
	case captionedDocument(msg) != nil:
		return captionedDocument(msg).GetContextInfo()
	case msg.GetStickerMessage() != nil:
		return msg.GetStickerMessage().GetContextInfo()
	case msg.GetContactMessage() != nil:
		return msg.GetContactMessage().GetContextInfo()
	case msg.GetContactsArrayMessage() != nil:
		return msg.GetContactsArrayMessage().GetContextInfo()
	case msg.GetLocationMessage() != nil:
		return msg.GetLocationMessage().GetContextInfo()
	case msg.GetLiveLocationMessage() != nil:
		return msg.GetLiveLocationMessage().GetContextInfo()
	case msg.GetPollCreationMessage() != nil:
		return msg.GetPollCreationMessage().GetContextInfo()
	case msg.GetPollCreationMessageV2() != nil:
		return msg.GetPollCreationMessageV2().GetContextInfo()
	case msg.GetPollCreationMessageV3() != nil:
		return msg.GetPollCreationMessageV3().GetContextInfo()
	case msg.GetEventMessage() != nil:
		return msg.GetEventMessage().GetContextInfo()
	default:
		return nil
	}
}
