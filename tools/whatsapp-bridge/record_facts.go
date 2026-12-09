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
	spoolRecordVersion = 2
	altSourceMessage   = "message"
	altSourceBridgeMap = "bridge_map"
)

type lidReverseLookup interface {
	GetLIDForPN(ctx context.Context, pn types.JID) (types.JID, error)
}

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
	l.contacts, l.lids = client.Contacts(), client.LIDs()
	l.ownPN, l.ownLID = client.OwnPN().ToNonAD(), client.OwnLID().ToNonAD()
	return l
}

func (l recordLookups) isOwn(jid types.JID) bool {
	j := jid.ToNonAD()
	return j.User != "" && ((l.ownLID.User != "" && j == l.ownLID) || (l.ownPN.User != "" && j == l.ownPN))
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
			if pn, err := store.GetPNForLID(ctx, p); err != nil {
				log.Printf("olympus-whatsapp-bridge: lookup PN for LID: %v", err)
			} else if isCounterpartUserJID(p, pn) {
				return pn.ToNonAD(), true
			}
		} else if rev, ok := store.(lidReverseLookup); ok {
			if lid, err := rev.GetLIDForPN(ctx, p); err != nil {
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

type chainedLIDLookup struct{ primary, fallback lidLookup }

func (c chainedLIDLookup) GetPNForLID(ctx context.Context, lid types.JID) (types.JID, error) {
	if pn, err := c.primary.GetPNForLID(ctx, lid); err == nil && !pn.IsEmpty() {
		return pn, nil
	}
	return c.fallback.GetPNForLID(ctx, lid)
}

type memoryLIDMap struct{ lidToPN, pnToLID map[types.JID]types.JID }

func (m *memoryLIDMap) add(a, b types.JID) {
	na, nb := a.ToNonAD(), b.ToNonAD()
	if !isCounterpartUserJID(na, nb) {
		return
	}
	if na.Server == types.HiddenUserServer {
		m.lidToPN[na], m.pnToLID[nb] = nb, na
	} else {
		m.lidToPN[nb], m.pnToLID[na] = na, nb
	}
}
func (m *memoryLIDMap) GetPNForLID(_ context.Context, lid types.JID) (types.JID, error) {
	return m.lidToPN[lid.ToNonAD()], nil
}
func (m *memoryLIDMap) GetLIDForPN(_ context.Context, pn types.JID) (types.JID, error) {
	return m.pnToLID[pn.ToNonAD()], nil
}

func historySyncLIDLookup(data *waHistorySync.HistorySync) lidLookup {
	if data == nil {
		return nil
	}
	m := &memoryLIDMap{lidToPN: map[types.JID]types.JID{}, pnToLID: map[types.JID]types.JID{}}
	for _, entry := range data.GetPhoneNumberToLidMappings() {
		pn, err1 := types.ParseJID(entry.GetPnJID())
		lid, err2 := types.ParseJID(entry.GetLidJID())
		if err1 == nil && err2 == nil {
			m.add(lid, pn)
		}
	}
	for _, conv := range data.GetConversations() {
		if chat, err := types.ParseJID(conv.GetID()); err == nil && isOneToOneUserJID(chat) {
			if alt := historyConversationAltJID(chat, conv); !alt.IsEmpty() {
				m.add(chat, alt)
			}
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
		if raw != "" {
			if cand, err := types.ParseJID(raw); err == nil && isCounterpartUserJID(p, cand) {
				return cand.ToNonAD()
			}
		}
	}
	return types.JID{}
}

func buildSpoolRecord(ctx context.Context, lookups recordLookups, audioStore *audioMediaStore, evt *events.Message) (spoolRecord, bool) {
	if rec, ok, err := buildSpoolRecordStrict(ctx, lookups, audioStore, evt); err == nil {
		return rec, ok
	}
	return spoolRecord{}, false
}

func buildSpoolRecordStrict(ctx context.Context, lookups recordLookups, audioStore *audioMediaStore, evt *events.Message) (spoolRecord, bool, error) {
	if evt == nil {
		return spoolRecord{}, false, nil
	}
	payloadMsg, editedTargetID, eventID, isEdit := unwrapEditPayload(evt)
	text, mediaType, ok := classifyPayload(payloadMsg)
	if !ok {
		return spoolRecord{}, false, nil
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
	savedName := ""
	if !info.IsFromMe {
		savedName = lookups.savedName(ctx, info.Sender)
	}
	rec := spoolRecord{
		RecordVersion:     spoolRecordVersion,
		ID:                eventID,
		ChatJID:           info.Chat.String(),
		ChatName:          lookups.chatName(ctx, info.Chat),
		SenderJID:         info.Sender.String(),
		SenderName:        info.PushName,
		FromMe:            info.IsFromMe,
		SenderContactName: savedName,
		Timestamp:         info.Timestamp.UTC().Format(time.RFC3339),
		Text:              text,
		Mentions:          mentions,
		MediaType:         mediaType,
	}
	rec.SenderAltJID, rec.SenderAltSource = resolveSenderAlt(ctx, info, lookups)
	rec.ChatAltJID, rec.ChatAltSource = resolveChatAlt(ctx, info, lookups)
	if isEdit {
		rec.MessageKind, rec.EditedTargetID = "edit", editedTargetID
	}
	ci := messageContextInfo(payloadMsg)
	rec.applyQuote(ctx, info, ci, lookups)
	rec.applyForward(ci)
	rec.applyLinkPreview(payloadMsg.GetExtendedTextMessage())
	if !isEdit {
		rec.applyReaction(payloadMsg.GetReactionMessage())
		var capStore *audioMediaStore
		var media capturableMedia
		var secs uint32
		if audio := payloadMsg.GetAudioMessage(); audio != nil {
			capStore, media, secs = audioStore, audio, audio.GetSeconds()
		} else if audioStore != nil {
			switch {
			case payloadMsg.GetImageMessage() != nil && audioStore.images != nil:
				capStore, media = audioStore.images, payloadMsg.GetImageMessage()
			case payloadMsg.GetVideoMessage() != nil && audioStore.video != nil:
				v := payloadMsg.GetVideoMessage()
				capStore, media, secs = audioStore.video, v, v.GetSeconds()
			case payloadMsg.GetPtvMessage() != nil && audioStore.video != nil:
				v := payloadMsg.GetPtvMessage()
				capStore, media, secs = audioStore.video, v, v.GetSeconds()
			}
		}
		if media != nil {
			res := capStore.captureMedia(ctx, rec.ChatJID, rec.ID, media, secs)
			rec.applyAudioCapture(res)
			if res.DownloadStatus == mediaWaitingStatus && audioStore != nil && audioStore.floor != nil {
				if err := audioStore.floor.addWaiting(waitingEntryFor(rec, media, secs)); err != nil {
					log.Print("olympus-whatsapp-bridge: waiting_media_insert_failed")
					audioStore.floor.status.recordError()
					return spoolRecord{}, false, err
				}
			}
		}
	}
	return rec, true, nil
}

func resolveMessageMentionsWithLookups(ctx context.Context, lookups recordLookups, msg *waE2E.Message, text string) (string, map[string]string) {
	mentionedJIDs := mentionedJIDsFromMessage(msg)
	if len(mentionedJIDs) == 0 || text == "" {
		return text, nil
	}
	return resolveMentionsInText(text, mentionedJIDs, func(jid types.JID) string { return lookups.mentionName(ctx, jid) })
}

func unwrapEditPayload(evt *events.Message) (*waE2E.Message, string, string, bool) {
	eventID := string(evt.Info.ID)
	if evt.SourceWebMsg != nil && evt.SourceWebMsg.GetKey().GetID() != "" {
		eventID = evt.SourceWebMsg.GetKey().GetID()
	}
	var rawTarget string
	var edited *waE2E.Message
	switch {
	case editProtocolMessage(evt.Message) != nil:
		pm := editProtocolMessage(evt.Message)
		rawTarget, edited = pm.GetKey().GetID(), pm.GetEditedMessage()
	case editProtocolMessage(evt.RawMessage) != nil:
		pm := editProtocolMessage(evt.RawMessage)
		rawTarget, edited = pm.GetKey().GetID(), evt.Message
		if edited == nil {
			edited = pm.GetEditedMessage()
		}
	case evt.IsEdit:
		rawTarget, edited = string(evt.Info.ID), evt.Message
	default:
		return evt.Message, "", string(evt.Info.ID), false
	}
	target := sanitizePreviewField(rawTarget, reactionTargetIDMaxBytes)
	if target == "" || edited == nil {
		return nil, "", eventID, true
	}
	return edited, target, eventID, true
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
	if pm := msg.GetProtocolMessage(); pm != nil && pm.GetType() == waE2E.ProtocolMessage_MESSAGE_EDIT {
		return pm
	}
	return nil
}

func isOneToOneUserJID(jid types.JID) bool {
	return jid.User != "" && (jid.Server == types.DefaultUserServer || jid.Server == types.HiddenUserServer)
}
func isCounterpartUserJID(a, b types.JID) bool {
	na, nb := a.ToNonAD(), b.ToNonAD()
	return na.User != "" && nb.User != "" &&
		((na.Server == types.HiddenUserServer && nb.Server == types.DefaultUserServer) ||
			(na.Server == types.DefaultUserServer && nb.Server == types.HiddenUserServer))
}
func resolveCounterpartJID(ctx context.Context, primary types.JID, msgAlts []types.JID, lookups recordLookups) (string, string) {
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
func senderMsgAlts(info types.MessageInfo) []types.JID {
	var alts []types.JID
	if !info.SenderAlt.IsEmpty() {
		alts = append(alts, info.SenderAlt)
	}
	if !info.IsFromMe && isOneToOneUserJID(info.Chat) {
		alts = append(alts, info.Chat)
		if !info.RecipientAlt.IsEmpty() {
			alts = append(alts, info.RecipientAlt)
		}
	}
	return alts
}
func chatMsgAlts(info types.MessageInfo) []types.JID {
	var alts []types.JID
	if !info.RecipientAlt.IsEmpty() {
		alts = append(alts, info.RecipientAlt)
	}
	if !info.IsFromMe {
		alts = append(alts, info.Sender)
		if !info.SenderAlt.IsEmpty() {
			alts = append(alts, info.SenderAlt)
		}
	}
	return alts
}
func resolveSenderAlt(ctx context.Context, info types.MessageInfo, lookups recordLookups) (string, string) {
	return resolveCounterpartJID(ctx, info.Sender, senderMsgAlts(info), lookups)
}
func resolveChatAlt(ctx context.Context, info types.MessageInfo, lookups recordLookups) (string, string) {
	if !isOneToOneUserJID(info.Chat) {
		return "", ""
	}
	return resolveCounterpartJID(ctx, info.Chat, chatMsgAlts(info), lookups)
}

func (rec *spoolRecord) applyQuote(ctx context.Context, info types.MessageInfo, ci *waE2E.ContextInfo, lookups recordLookups) {
	if ci == nil {
		return
	}
	stanzaID := sanitizePreviewField(ci.GetStanzaID(), reactionTargetIDMaxBytes)
	if stanzaID == "" {
		return
	}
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
		msgAlts = senderMsgAlts(info)
	} else if isOneToOneUserJID(info.Chat) && author == info.Chat.ToNonAD() {
		msgAlts = chatMsgAlts(info)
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
	if nl != nil {
		rec.ForwardedChannelJID = sanitizePreviewField(nl.GetNewsletterJID(), reactionTargetChatJIDMaxBytes)
		rec.ForwardedChannelName = sanitizePreviewField(nl.GetNewsletterName(), senderContactNameMaxBytes)
	}
}
func messageContextInfo(msg *waE2E.Message) *waE2E.ContextInfo {
	if msg == nil {
		return nil
	}
	for _, h := range []interface{ GetContextInfo() *waE2E.ContextInfo }{
		msg.GetExtendedTextMessage(), msg.GetImageMessage(), msg.GetVideoMessage(), msg.GetPtvMessage(),
		msg.GetAudioMessage(), msg.GetDocumentMessage(), captionedDocument(msg), msg.GetStickerMessage(),
		msg.GetContactMessage(), msg.GetContactsArrayMessage(), msg.GetLocationMessage(), msg.GetLiveLocationMessage(),
		msg.GetPollCreationMessage(), msg.GetPollCreationMessageV2(), msg.GetPollCreationMessageV3(), msg.GetEventMessage(),
	} {
		if ci := h.GetContextInfo(); ci != nil {
			return ci
		}
	}
	return nil
}
