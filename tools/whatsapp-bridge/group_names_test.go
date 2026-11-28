package main

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	"go.mau.fi/whatsmeow/proto/waHistorySync"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
	"google.golang.org/protobuf/proto"
)

func TestGroupNameCacheSeedsPersistsAndReloads(t *testing.T) {
	dir := t.TempDir()
	groupA := types.NewJID("120363000000000111", types.GroupServer)
	groupB := types.NewJID("120363000000000222", types.GroupServer)

	lookupCalls := 0
	cache := newGroupNameCache(
		dir,
		func(chat types.JID) (*types.GroupInfo, error) {
			lookupCalls++
			if chat == groupB {
				return &types.GroupInfo{JID: groupB, GroupName: types.GroupName{Name: "Sala\nAmor"}}, nil
			}
			return nil, errors.New("not found")
		},
		func() ([]*types.GroupInfo, error) {
			return []*types.GroupInfo{
				{JID: groupA, GroupName: types.GroupName{Name: "Family  Chat"}},
			}, nil
		},
	)
	cache.seedFromJoined()

	if got := cache.nameFor(groupA); got != "Family Chat" {
		t.Fatalf("seeded groupA = %q, want %q", got, "Family Chat")
	}
	if lookupCalls != 0 {
		t.Fatalf("seeded groupA triggered %d lookups, want 0", lookupCalls)
	}

	if got := cache.nameFor(groupB); got != "Sala Amor" {
		t.Fatalf("fallback groupB = %q, want %q", got, "Sala Amor")
	}
	if got := cache.nameFor(groupB); got != "Sala Amor" {
		t.Fatalf("cached groupB = %q, want %q", got, "Sala Amor")
	}
	if lookupCalls != 1 {
		t.Fatalf("groupB triggered %d lookups, want 1", lookupCalls)
	}

	raw, err := os.ReadFile(filepath.Join(dir, groupNamesFileName))
	if err != nil {
		t.Fatalf("reading persisted group names: %v", err)
	}
	var receipt groupNamesReceipt
	if err := json.Unmarshal(raw, &receipt); err != nil {
		t.Fatalf("parsing persisted group names: %v", err)
	}
	if receipt.Groups[groupA.String()] != "Family Chat" || receipt.Groups[groupB.String()] != "Sala Amor" {
		t.Fatalf("persisted groups = %+v", receipt.Groups)
	}

	// A fresh cache with no network callbacks reads the persisted names from disk.
	reloaded := newGroupNameCache(dir, nil, nil)
	if got := reloaded.nameFor(groupB); got != "Sala Amor" {
		t.Fatalf("reloaded groupB = %q, want %q", got, "Sala Amor")
	}
}

func TestGroupNameCacheCooldownOnLookupFailure(t *testing.T) {
	group := types.NewJID("120363000000000333", types.GroupServer)
	now := time.Date(2026, 11, 28, 22, 0, 0, 0, time.UTC)
	calls := 0
	cache := newGroupNameCache("", func(types.JID) (*types.GroupInfo, error) {
		calls++
		if calls == 1 {
			return nil, errors.New("temporary")
		}
		return &types.GroupInfo{JID: group, GroupName: types.GroupName{Name: "Recovered Group"}}, nil
	}, nil)
	cache.now = func() time.Time { return now }

	if got := cache.nameFor(group); got != "" {
		t.Fatalf("first failed lookup = %q, want empty", got)
	}
	if got := cache.nameFor(group); got != "" {
		t.Fatalf("during cooldown = %q, want empty", got)
	}
	if calls != 1 {
		t.Fatalf("calls during cooldown = %d, want 1", calls)
	}

	now = now.Add(groupNameErrorCooldown + time.Second)
	if got := cache.nameFor(group); got != "Recovered Group" {
		t.Fatalf("after cooldown = %q, want %q", got, "Recovered Group")
	}
	if calls != 2 {
		t.Fatalf("calls after cooldown = %d, want 2", calls)
	}
}

func TestHistorySyncSeedsGroupNamesBeforeRecording(t *testing.T) {
	group := "120363000000000444@g.us"
	conv := historyConversation(group, "m1")
	conv.Name = proto.String("Sala Amor")
	data := &waHistorySync.HistorySync{Conversations: []*waHistorySync.Conversation{conv}}

	cache := newGroupNameCache("", nil, nil)
	parse := func(chat types.JID, msg *waHistorySync.HistorySyncMsg) (*events.Message, bool) {
		return &events.Message{Info: types.MessageInfo{MessageSource: types.MessageSource{Chat: chat}, ID: msg.GetMessage().GetKey().GetID()}}, true
	}
	record := func(evt *events.Message) (spoolRecord, bool) {
		return spoolRecord{ID: string(evt.Info.ID), ChatJID: evt.Info.Chat.String(), ChatName: cache.nameFor(evt.Info.Chat)}, true
	}
	var spooled []spoolRecord
	n := captureHistorySyncNamed(data, map[string]struct{}{"*": {}}, nil, cache.remember, parse, record, func(rec spoolRecord) {
		spooled = append(spooled, rec)
	})
	if n != 1 || len(spooled) != 1 {
		t.Fatalf("spooled = %d (%v), want 1", n, spooled)
	}
	if spooled[0].ChatName != "Sala Amor" {
		t.Fatalf("ChatName = %q, want %q", spooled[0].ChatName, "Sala Amor")
	}
}
