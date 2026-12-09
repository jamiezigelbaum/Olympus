//go:build darwin || linux

package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"go.mau.fi/whatsmeow/proto/waHistorySync"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
	"google.golang.org/protobuf/proto"
)

const sixthNameRoadEnv = "L7_SIXTH_NAME_ROAD"
const sixthNewName = "Workshop"

var sixthNameChat = types.NewJID("120363000000000001", types.GroupServer)

func TestSixthNameCrashFixture(t *testing.T) {
	road := os.Getenv(sixthNameRoadEnv)
	if road == "" {
		t.Skip("name crash subprocess only")
	}
	state := os.Getenv(stateDirEnv)
	deps := sixthBridge(func(c *scriptedProviderClient) {
		info := &types.GroupInfo{
			JID: sixthNameChat, GroupName: types.GroupName{Name: sixthNewName},
		}
		switch road {
		case "first-message-lookup":
			c.groups[sixthNameChat] = info
			c.emit(textEvent(sixthNameChat, "lookup", "made-up first message"))
		case "history":
			conversation := historyConversation(sixthNameChat.String(), "history")
			conversation.Name = proto.String(sixthNewName)
			c.emit(&events.HistorySync{Data: &waHistorySync.HistorySync{
				Conversations: []*waHistorySync.Conversation{conversation},
			}})
		case "joined-groups":
			c.joined = []*types.GroupInfo{info}
			c.emit(&events.Connected{})
		case "group-info":
			c.emit(&events.GroupInfo{JID: sixthNameChat, Name: &info.GroupName})
		}
	}, testVolume)

	deps.writeHook = func(point string) {
		if point == "group_names_after_write" {
			sixthKill(t)
		}
		if point != "group_names" {
			return
		}
		// The existing hook is just before rename. Finish that one disk
		// operation in the fixture, then kill before remember can enqueue.
		pattern := filepath.Join(state, "spool", ".tmp", "*", "atomic", "*.tmp")
		paths, err := filepath.Glob(pattern)
		if err != nil {
			t.Fatal(err)
		}
		for _, path := range paths {
			raw, err := os.ReadFile(path)
			var receipt groupNamesReceipt
			if err == nil && json.Unmarshal(raw, &receipt) == nil &&
				receipt.Groups[sixthNameChat.String()] == sixthNewName {
				if err := os.Rename(path, filepath.Join(state, "group-names.json")); err != nil {
					t.Fatal(err)
				}
				sixthKill(t)
			}
		}
		t.Fatal("snapshot write hook did not find the new title in its temp")
	}
	if err := run([]string{"--capture-approved"}, deps); err != nil {
		t.Fatal(err)
	}
}

// The connector test drains this bridge's output through the shipped sync.
func TestSixthNameRestartFixture(t *testing.T) {
	road := os.Getenv("L7_SIXTH_NAME_RESTART")
	if road == "" {
		t.Skip("name restart subprocess only")
	}
	state := os.Getenv(stateDirEnv)
	seedPairedSession(t, state)
	const alsoApproved = "120363000000000002@g.us"
	const narrowed = "120363000000000003@g.us"
	writeCallerFile(t, filepath.Join(state, "group-names.json"),
		`{"version":1,"groups":{"`+alsoApproved+`":"Studio","`+narrowed+`":"Narrowed"}}`)
	scope := sixthNameChat.String() + "," + alsoApproved
	sixthChild(t, state, sixthNameChat.String(), "TestSixthNameCrashFixture", sixthNameRoadEnv+"="+road)

	var receipt groupNamesReceipt
	raw := readFileOrFail(t, filepath.Join(state, "group-names.json"))
	if err := json.Unmarshal([]byte(raw), &receipt); err != nil ||
		receipt.Groups[sixthNameChat.String()] != sixthNewName {
		t.Fatalf("crash missed durable name: %v", err)
	}
	spool := filepath.Join(state, "spool")
	for _, record := range readAllHandoverRecords(t, spool) {
		if record.ChatJID == sixthNameChat.String() && record.ChatName == sixthNewName {
			t.Fatal("name was already published before the crash")
		}
	}

	t.Setenv(stateDirEnv, state)
	t.Setenv(allowedChatsEnv, scope)
	deps := sixthBridge(func(*scriptedProviderClient) {}, testVolume)
	if err := run([]string{"--capture-approved"}, deps); err != nil {
		t.Fatal(err)
	}
}
