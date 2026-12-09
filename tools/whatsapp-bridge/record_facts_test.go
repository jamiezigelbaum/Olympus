package main

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"go.mau.fi/whatsmeow/proto/waCommon"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/proto/waHistorySync"
	"go.mau.fi/whatsmeow/proto/waWeb"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
	"google.golang.org/protobuf/proto"
)

type fakeBiLIDs struct {
	lidToPN map[types.JID]types.JID
	pnToLID map[types.JID]types.JID
}

func (f fakeBiLIDs) GetPNForLID(_ context.Context, lid types.JID) (types.JID, error) {
	return f.lidToPN[lid.ToNonAD()], nil
}

func (f fakeBiLIDs) GetLIDForPN(_ context.Context, pn types.JID) (types.JID, error) {
	return f.pnToLID[pn.ToNonAD()], nil
}

func TestBuildSpoolRecordVersionAndAdditionsOnly(t *testing.T) {
	text := "plain hello"
	rec, ok := recordFromMessage(context.Background(), nil, nil, &events.Message{
		Info: types.MessageInfo{
			MessageSource: types.MessageSource{
				Chat:   types.JID{User: "15550101", Server: types.DefaultUserServer},
				Sender: types.JID{User: "15550101", Server: types.DefaultUserServer},
			},
			ID:        types.MessageID("plain-v2"),
			PushName:  "Alice",
			Timestamp: time.Date(2026, 12, 8, 10, 0, 0, 0, time.UTC),
		},
		Message: &waE2E.Message{Conversation: &text},
	})
	if !ok {
		t.Fatal("expected plain message to be spooled")
	}
	if rec.RecordVersion != spoolRecordVersion {
		t.Fatalf("record_version = %d, want %d", rec.RecordVersion, spoolRecordVersion)
	}
	encoded, err := json.Marshal(rec)
	if err != nil {
		t.Fatal(err)
	}
	for _, absent := range []string{
		"sender_alt_jid", "sender_alt_source",
		"chat_alt_jid", "chat_alt_source",
		"quoted_message_id", "quoted_author_jid", "quoted_author_alt_jid", "quoted_author_alt_source",
		"forwarded", "forwarded_channel_jid", "forwarded_channel_name",
		"message_kind", "edited_target_id",
	} {
		if strings.Contains(string(encoded), `"`+absent+`"`) {
			t.Fatalf("optional field %q unexpectedly serialized on plain message: %s", absent, encoded)
		}
	}

	// Old v1 spool records (no record_version or new fields) still unmarshal cleanly.
	oldLine := `{"id":"old-1","chat_jid":"15550101@s.whatsapp.net","chat_name":"Alice","sender_jid":"15550101@s.whatsapp.net","sender_name":"Alice","from_me":false,"timestamp":"2026-10-01T09:00:00Z","text":"legacy"}`
	var oldRec spoolRecord
	if err := json.Unmarshal([]byte(oldLine), &oldRec); err != nil {
		t.Fatalf("unmarshal legacy spool line: %v", err)
	}
	if oldRec.RecordVersion != 0 || oldRec.ID != "old-1" || oldRec.Text != "legacy" {
		t.Fatalf("legacy record = %#v", oldRec)
	}
}

func TestBuildSpoolRecordSenderAndChatIDsWithProvenance(t *testing.T) {
	ctx := context.Background()
	zoePN := types.JID{User: "15550100", Server: types.DefaultUserServer}
	zoeLID := types.JID{User: "420001", Server: types.HiddenUserServer}
	ownPN := types.JID{User: "15550000", Server: types.DefaultUserServer}
	ownLID := types.JID{User: "100001", Server: types.HiddenUserServer}
	group := types.JID{User: "1203630111", Server: types.GroupServer}
	lids := fakeBiLIDs{
		lidToPN: map[types.JID]types.JID{zoeLID: zoePN},
		pnToLID: map[types.JID]types.JID{zoePN: zoeLID},
	}
	lookups := recordLookups{
		contacts: fakeContacts{zoePN: {Found: true, FullName: "Zoë Laurent"}},
		lids:     lids,
		ownPN:    ownPN,
		ownLID:   ownLID,
	}

	t.Run("provider message supplies sender alt in group; group chat has no alt", func(t *testing.T) {
		evt := textEvent(group, "g-1", "hi group")
		evt.Info.Sender = types.JID{User: zoeLID.User, Device: 3, Server: types.HiddenUserServer}
		evt.Info.SenderAlt = types.JID{User: zoePN.User, Device: 3, Server: types.DefaultUserServer}
		rec, ok := buildSpoolRecord(ctx, recordLookups{}, nil, evt)
		if !ok {
			t.Fatal("expected record")
		}
		if rec.SenderAltJID != zoePN.String() || rec.SenderAltSource != altSourceMessage {
			t.Fatalf("sender alt = (%q, %q), want (%q, %q)", rec.SenderAltJID, rec.SenderAltSource, zoePN.String(), altSourceMessage)
		}
		if rec.ChatAltJID != "" || rec.ChatAltSource != "" {
			t.Fatalf("group chat unexpectedly got chat alt (%q, %q)", rec.ChatAltJID, rec.ChatAltSource)
		}
	})

	t.Run("bridge map resolves phone for LID and LID for phone", func(t *testing.T) {
		evtLID := textEvent(group, "g-2", "from lid")
		evtLID.Info.Sender = zoeLID
		recLID, ok := buildSpoolRecord(ctx, lookups, nil, evtLID)
		if !ok || recLID.SenderAltJID != zoePN.String() || recLID.SenderAltSource != altSourceBridgeMap {
			t.Fatalf("LID->PN bridge map = (%q, %q), want (%q, %q)", recLID.SenderAltJID, recLID.SenderAltSource, zoePN.String(), altSourceBridgeMap)
		}

		evtPN := textEvent(group, "g-3", "from pn")
		evtPN.Info.Sender = zoePN
		recPN, ok := buildSpoolRecord(ctx, lookups, nil, evtPN)
		if !ok || recPN.SenderAltJID != zoeLID.String() || recPN.SenderAltSource != altSourceBridgeMap {
			t.Fatalf("PN->LID bridge map = (%q, %q), want (%q, %q)", recPN.SenderAltJID, recPN.SenderAltSource, zoeLID.String(), altSourceBridgeMap)
		}
	})

	t.Run("unknown LID is never guessed from matching contact name", func(t *testing.T) {
		evt := textEvent(group, "g-unknown", "hi")
		evt.Info.Sender = types.JID{User: "999999", Server: types.HiddenUserServer}
		evt.Info.PushName = "Zoë Laurent"
		rec, ok := buildSpoolRecord(ctx, lookups, nil, evt)
		if !ok {
			t.Fatal("expected record")
		}
		if rec.SenderAltJID != "" || rec.SenderAltSource != "" {
			t.Fatalf("unknown LID got guessed alt (%q, %q)", rec.SenderAltJID, rec.SenderAltSource)
		}
	})

	t.Run("outgoing 1:1 DM keeps chat RecipientAlt apart from sender own LID", func(t *testing.T) {
		evt := textEvent(zoeLID, "dm-out-1", "sent by me")
		evt.Info.IsFromMe = true
		evt.Info.Sender = ownPN
		evt.Info.RecipientAlt = zoePN
		rec, ok := buildSpoolRecord(ctx, lookups, nil, evt)
		if !ok {
			t.Fatal("expected record")
		}
		if rec.ChatAltJID != zoePN.String() || rec.ChatAltSource != altSourceMessage {
			t.Fatalf("chat alt = (%q, %q), want (%q, %q)", rec.ChatAltJID, rec.ChatAltSource, zoePN.String(), altSourceMessage)
		}
		if rec.SenderAltJID != ownLID.String() || rec.SenderAltSource != altSourceBridgeMap {
			t.Fatalf("sender alt = (%q, %q), want own LID (%q, %q)", rec.SenderAltJID, rec.SenderAltSource, ownLID.String(), altSourceBridgeMap)
		}
	})

	t.Run("incoming 1:1 DM with phone chat and LID sender pairs both from message", func(t *testing.T) {
		evt := textEvent(zoePN, "dm-in-1", "hi")
		evt.Info.Sender = zoeLID
		rec, ok := buildSpoolRecord(ctx, recordLookups{}, nil, evt)
		if !ok {
			t.Fatal("expected record")
		}
		if rec.SenderAltJID != zoePN.String() || rec.SenderAltSource != altSourceMessage {
			t.Fatalf("sender alt = (%q, %q)", rec.SenderAltJID, rec.SenderAltSource)
		}
		if rec.ChatAltJID != zoeLID.String() || rec.ChatAltSource != altSourceMessage {
			t.Fatalf("chat alt = (%q, %q)", rec.ChatAltJID, rec.ChatAltSource)
		}
	})
}

func TestBuildSpoolRecordQuoteCarriesIDsNeverText(t *testing.T) {
	ctx := context.Background()
	zoePN := types.JID{User: "15550100", Server: types.DefaultUserServer}
	zoeLID := types.JID{User: "420001", Server: types.HiddenUserServer}
	lookups := recordLookups{
		lids: fakeBiLIDs{
			lidToPN: map[types.JID]types.JID{zoeLID: zoePN},
			pnToLID: map[types.JID]types.JID{zoePN: zoeLID},
		},
	}

	replyText := "Got it, thanks!"
	secretQuotedBody := "TOP_SECRET_BANK_PIN_998877"
	evt := &events.Message{
		Info: types.MessageInfo{
			MessageSource: types.MessageSource{
				Chat:   types.JID{User: "1203630111", Server: types.GroupServer},
				Sender: types.JID{User: "15550102", Server: types.DefaultUserServer},
			},
			ID:        types.MessageID("reply-1"),
			Timestamp: time.Date(2026, 12, 8, 10, 5, 0, 0, time.UTC),
		},
		Message: &waE2E.Message{
			ExtendedTextMessage: &waE2E.ExtendedTextMessage{
				Text: &replyText,
				ContextInfo: &waE2E.ContextInfo{
					StanzaID:    proto.String("orig-secret-1"),
					Participant: proto.String(zoeLID.String()),
					QuotedMessage: &waE2E.Message{
						Conversation: proto.String(secretQuotedBody),
					},
				},
			},
		},
	}
	rec, ok := buildSpoolRecord(ctx, lookups, nil, evt)
	if !ok {
		t.Fatal("expected quote record")
	}
	if rec.QuotedMessageID != "orig-secret-1" {
		t.Fatalf("quoted_message_id = %q, want orig-secret-1", rec.QuotedMessageID)
	}
	if rec.QuotedAuthorJID != zoeLID.String() {
		t.Fatalf("quoted_author_jid = %q, want %q", rec.QuotedAuthorJID, zoeLID.String())
	}
	if rec.QuotedAuthorAltJID != zoePN.String() || rec.QuotedAuthorAltSource != altSourceBridgeMap {
		t.Fatalf("quoted_author_alt = (%q, %q), want (%q, %q)", rec.QuotedAuthorAltJID, rec.QuotedAuthorAltSource, zoePN.String(), altSourceBridgeMap)
	}
	encoded, err := json.Marshal(rec)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(encoded), secretQuotedBody) || strings.Contains(string(encoded), "quoted_text") {
		t.Fatalf("quoted text leaked into spool line: %s", encoded)
	}

	// Quote without participant keeps quoted_author_jid absent (never guessed).
	evtNoPart := &events.Message{
		Info: evt.Info,
		Message: &waE2E.Message{
			ImageMessage: &waE2E.ImageMessage{
				Caption: proto.String("photo reply"),
				ContextInfo: &waE2E.ContextInfo{
					StanzaID: proto.String("orig-2"),
				},
			},
		},
	}
	recNoPart, ok := buildSpoolRecord(ctx, lookups, nil, evtNoPart)
	if !ok || recNoPart.QuotedMessageID != "orig-2" || recNoPart.QuotedAuthorJID != "" {
		t.Fatalf("quote without participant = %#v", recNoPart)
	}
}

func TestBuildSpoolRecordForwardFlagAndChannel(t *testing.T) {
	ctx := context.Background()
	forwarder := types.JID{User: "15550105", Server: types.DefaultUserServer}
	group := types.JID{User: "1203630111", Server: types.GroupServer}

	t.Run("plain forward without origin keeps sender as forwarder", func(t *testing.T) {
		evt := &events.Message{
			Info: types.MessageInfo{
				MessageSource: types.MessageSource{Chat: group, Sender: forwarder},
				ID:            types.MessageID("fwd-plain"),
				PushName:      "Jose",
				Timestamp:     time.Date(2026, 12, 8, 10, 10, 0, 0, time.UTC),
			},
			Message: &waE2E.Message{
				ExtendedTextMessage: &waE2E.ExtendedTextMessage{
					Text: proto.String("Courier arrives at noon."),
					ContextInfo: &waE2E.ContextInfo{
						IsForwarded:     proto.Bool(true),
						ForwardingScore: proto.Uint32(2),
					},
				},
			},
		}
		rec, ok := buildSpoolRecord(ctx, recordLookups{}, nil, evt)
		if !ok {
			t.Fatal("expected forward record")
		}
		if !rec.Forwarded || rec.SenderJID != forwarder.String() {
			t.Fatalf("plain forward = %#v", rec)
		}
		if rec.ForwardedChannelJID != "" || rec.ForwardedChannelName != "" {
			t.Fatalf("unexpected channel fields on plain forward: %#v", rec)
		}
	})

	t.Run("newsletter forward records channel jid and name", func(t *testing.T) {
		evt := &events.Message{
			Info: types.MessageInfo{
				MessageSource: types.MessageSource{Chat: group, Sender: forwarder},
				ID:            types.MessageID("fwd-chan"),
				PushName:      "Jose",
				Timestamp:     time.Date(2026, 12, 8, 10, 11, 0, 0, time.UTC),
			},
			Message: &waE2E.Message{
				ExtendedTextMessage: &waE2E.ExtendedTextMessage{
					Text: proto.String("Channel bulletin."),
					ContextInfo: &waE2E.ContextInfo{
						IsForwarded: proto.Bool(true),
						ForwardedNewsletterMessageInfo: &waE2E.ContextInfo_ForwardedNewsletterMessageInfo{
							NewsletterJID:  proto.String("120363999@newsletter"),
							NewsletterName: proto.String("Meridian Dispatch"),
						},
					},
				},
			},
		}
		rec, ok := buildSpoolRecord(ctx, recordLookups{}, nil, evt)
		if !ok {
			t.Fatal("expected channel forward record")
		}
		if !rec.Forwarded || rec.SenderJID != forwarder.String() {
			t.Fatalf("channel forward = %#v", rec)
		}
		if rec.ForwardedChannelJID != "120363999@newsletter" || rec.ForwardedChannelName != "Meridian Dispatch" {
			t.Fatalf("channel = (%q, %q)", rec.ForwardedChannelJID, rec.ForwardedChannelName)
		}
	})
}

func TestBuildSpoolRecordEditLiveAndCaptionAndRevoke(t *testing.T) {
	ctx := context.Background()
	chat := types.JID{User: "15550100", Server: types.DefaultUserServer}
	sender := types.JID{User: "420001", Server: types.HiddenUserServer}

	t.Run("live unwrapped edit records target id and new text", func(t *testing.T) {
		evt := &events.Message{
			Info: types.MessageInfo{
				MessageSource: types.MessageSource{Chat: chat, Sender: sender},
				ID:            types.MessageID("edit-evt-1"),
				PushName:      "Zoe L.",
				Timestamp:     time.Date(2026, 12, 8, 10, 20, 0, 0, time.UTC),
			},
			IsEdit: true,
			Message: &waE2E.Message{
				ProtocolMessage: &waE2E.ProtocolMessage{
					Type: waE2E.ProtocolMessage_MESSAGE_EDIT.Enum(),
					Key:  &waCommon.MessageKey{ID: proto.String("orig-1")},
					EditedMessage: &waE2E.Message{
						Conversation: proto.String("Updated: Thursday at 14:30."),
					},
				},
			},
		}
		rec, ok := buildSpoolRecord(ctx, recordLookups{}, nil, evt)
		if !ok {
			t.Fatal("expected edit record")
		}
		if rec.RecordVersion != spoolRecordVersion || rec.MessageKind != "edit" || rec.EditedTargetID != "orig-1" {
			t.Fatalf("edit fields = %#v", rec)
		}
		if rec.ID != "edit-evt-1" || rec.Text != "Updated: Thursday at 14:30." || rec.MediaType != "" {
			t.Fatalf("edit payload = %#v", rec)
		}
	})

	t.Run("caption edit extracts new text without downloading media", func(t *testing.T) {
		dl := &fakeDownloader{bytes: []byte("should-not-download")}
		store := newTestAudioStore(t.TempDir(), dl)
		store.images = newTestAudioStore(t.TempDir(), dl)
		evt := &events.Message{
			Info: types.MessageInfo{
				MessageSource: types.MessageSource{Chat: chat, Sender: sender},
				ID:            types.MessageID("edit-cap-1"),
				Timestamp:     time.Date(2026, 12, 8, 10, 21, 0, 0, time.UTC),
			},
			Message: &waE2E.Message{
				EditedMessage: &waE2E.FutureProofMessage{
					Message: &waE2E.Message{
						ProtocolMessage: &waE2E.ProtocolMessage{
							Type: waE2E.ProtocolMessage_MESSAGE_EDIT.Enum(),
							Key:  &waCommon.MessageKey{ID: proto.String("img-1")},
							EditedMessage: &waE2E.Message{
								ImageMessage: &waE2E.ImageMessage{Caption: proto.String("fixed caption")},
							},
						},
					},
				},
			},
		}
		rec, ok := buildSpoolRecord(ctx, recordLookups{}, store, evt)
		if !ok || rec.MessageKind != "edit" || rec.EditedTargetID != "img-1" || rec.Text != "fixed caption" || rec.MediaType != "" {
			t.Fatalf("caption edit = %#v", rec)
		}
		if dl.calls != 0 {
			t.Fatalf("edit unexpectedly triggered %d media downloads", dl.calls)
		}
	})

	t.Run("delete for everyone (REVOKE) remains dropped", func(t *testing.T) {
		evt := &events.Message{
			Info: types.MessageInfo{
				MessageSource: types.MessageSource{Chat: chat, Sender: sender},
				ID:            types.MessageID("rev-evt-1"),
				Timestamp:     time.Date(2026, 12, 8, 10, 22, 0, 0, time.UTC),
			},
			Message: &waE2E.Message{
				ProtocolMessage: &waE2E.ProtocolMessage{
					Type: waE2E.ProtocolMessage_REVOKE.Enum(),
					Key:  &waCommon.MessageKey{ID: proto.String("orig-1")},
				},
			},
		}
		if _, ok := buildSpoolRecord(ctx, recordLookups{}, nil, evt); ok {
			t.Fatal("REVOKE should remain dropped by the bridge")
		}
	})
}

func TestHistorySyncUsesSameSpoolBuilderForAllFacts(t *testing.T) {
	ctx := context.Background()
	zoePN := "15550100@s.whatsapp.net"
	zoeLID := "420001@lid"
	groupJID := "1203630111@g.us"
	ts := uint64(time.Date(2026, 12, 8, 9, 0, 0, 0, time.UTC).Unix())

	editRaw := &waE2E.Message{
		EditedMessage: &waE2E.FutureProofMessage{
			Message: &waE2E.Message{
				ProtocolMessage: &waE2E.ProtocolMessage{
					Type: waE2E.ProtocolMessage_MESSAGE_EDIT.Enum(),
					Key:  &waCommon.MessageKey{ID: proto.String("h-orig")},
					EditedMessage: &waE2E.Message{
						Conversation: proto.String("History edited text"),
					},
				},
			},
		},
	}

	data := &waHistorySync.HistorySync{
		PhoneNumberToLidMappings: []*waHistorySync.PhoneNumberToLIDMapping{
			{PnJID: proto.String(zoePN), LidJID: proto.String(zoeLID)},
		},
		Conversations: []*waHistorySync.Conversation{
			{
				ID:     proto.String(zoeLID),
				PnJID:  proto.String(zoePN),
				LidJID: proto.String(zoeLID),
				Messages: []*waHistorySync.HistorySyncMsg{
					{
						Message: &waWeb.WebMessageInfo{
							Key:              &waCommon.MessageKey{ID: proto.String("h-orig"), RemoteJID: proto.String(zoeLID)},
							MessageTimestamp: proto.Uint64(ts),
							Message:          &waE2E.Message{Conversation: proto.String("Original DM")},
						},
					},
					{
						Message: &waWeb.WebMessageInfo{
							Key:              &waCommon.MessageKey{ID: proto.String("h-edit-evt"), RemoteJID: proto.String(zoeLID)},
							MessageTimestamp: proto.Uint64(ts + 60),
							Message:          editRaw,
						},
					},
				},
			},
			{
				ID: proto.String(groupJID),
				Messages: []*waHistorySync.HistorySyncMsg{
					{
						Message: &waWeb.WebMessageInfo{
							Key:              &waCommon.MessageKey{ID: proto.String("h-qf"), RemoteJID: proto.String(groupJID), Participant: proto.String(zoeLID)},
							Participant:      proto.String(zoeLID),
							MessageTimestamp: proto.Uint64(ts + 120),
							Message: &waE2E.Message{
								ExtendedTextMessage: &waE2E.ExtendedTextMessage{
									Text: proto.String("Quoted and forwarded in history"),
									ContextInfo: &waE2E.ContextInfo{
										StanzaID:      proto.String("h-orig"),
										Participant:   proto.String(zoeLID),
										QuotedMessage: &waE2E.Message{Conversation: proto.String("NEVER_LEAK")},
										IsForwarded:   proto.Bool(true),
									},
								},
							},
						},
					},
				},
			},
		},
	}

	// Emulate whatsmeow Client.ParseWebMessage (including UnwrapRaw + MESSAGE_EDIT rewrite).
	parseLikeClient := func(chat types.JID, msg *waHistorySync.HistorySyncMsg) (*events.Message, bool) {
		web := msg.GetMessage()
		sender := chat
		if web.GetParticipant() != "" {
			sender, _ = types.ParseJID(web.GetParticipant())
		}
		evt := &events.Message{
			RawMessage:   web.GetMessage(),
			SourceWebMsg: web,
			Info: types.MessageInfo{
				MessageSource: types.MessageSource{
					Chat:     chat,
					Sender:   sender,
					IsFromMe: web.GetKey().GetFromMe(),
					IsGroup:  chat.Server == types.GroupServer,
				},
				ID:        types.MessageID(web.GetKey().GetID()),
				Timestamp: time.Unix(int64(web.GetMessageTimestamp()), 0),
			},
		}
		evt.UnwrapRaw()
		if evt.Message.GetProtocolMessage().GetType() == waE2E.ProtocolMessage_MESSAGE_EDIT {
			evt.Info.ID = types.MessageID(evt.Message.GetProtocolMessage().GetKey().GetID())
			evt.Message = evt.Message.GetProtocolMessage().GetEditedMessage()
		}
		return evt, true
	}

	lookups := lookupsFromClient(ctx, nil, historySyncLIDLookup(data))
	var spooled []spoolRecord
	n := captureHistorySyncNamed(
		data,
		map[string]struct{}{"*": {}},
		nil,
		nil,
		parseLikeClient,
		func(evt *events.Message) (spoolRecord, bool) { return buildSpoolRecord(ctx, lookups, nil, evt) },
		func(rec spoolRecord) { spooled = append(spooled, rec) },
	)
	if n != 3 || len(spooled) != 3 {
		t.Fatalf("spooled = %d (%#v), want 3", n, spooled)
	}

	dmOrig := spooled[0]
	if dmOrig.RecordVersion != spoolRecordVersion || dmOrig.ChatAltJID != zoePN || dmOrig.ChatAltSource != altSourceMessage || dmOrig.SenderAltJID != zoePN || dmOrig.SenderAltSource != altSourceMessage {
		t.Fatalf("history DM record = %#v", dmOrig)
	}

	dmEdit := spooled[1]
	if dmEdit.MessageKind != "edit" || dmEdit.EditedTargetID != "h-orig" || dmEdit.ID != "h-edit-evt" || dmEdit.Text != "History edited text" {
		t.Fatalf("history edit record = %#v", dmEdit)
	}

	grp := spooled[2]
	if grp.SenderAltJID != zoePN || grp.SenderAltSource != altSourceBridgeMap {
		t.Fatalf("history group sender alt = (%q, %q)", grp.SenderAltJID, grp.SenderAltSource)
	}
	if grp.QuotedMessageID != "h-orig" || grp.QuotedAuthorJID != zoeLID || grp.QuotedAuthorAltJID != zoePN || !grp.Forwarded {
		t.Fatalf("history quote/forward = %#v", grp)
	}
	encoded, _ := json.Marshal(grp)
	if strings.Contains(string(encoded), "NEVER_LEAK") {
		t.Fatalf("quoted text leaked in history sync: %s", encoded)
	}
}
