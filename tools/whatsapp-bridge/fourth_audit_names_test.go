//go:build darwin || linux

package main

import (
	"fmt"
	"path/filepath"
	"reflect"
	"testing"
	"time"

	"go.mau.fi/whatsmeow/proto/waHistorySync"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
	"google.golang.org/protobuf/proto"
)

func TestFourthAuditNameChangesPublishOnAllFourRoads(t *testing.T) {
	group := types.NewJID("120363000000000001", types.GroupServer)
	other := types.NewJID("120363000000000002", types.GroupServer)
	groupInfo := func(jid types.JID, name string) *types.GroupInfo {
		return &types.GroupInfo{JID: jid, GroupName: types.GroupName{Name: name}}
	}
	type named struct{ chat, name string }
	for _, road := range []string{"first-message lookup", "history", "joined groups", "group info"} {
		helper := filepath.Join(t.TempDir(), "helper")
		seedPairedSession(t, helper)
		scope := group.String() + "," + other.String()
		spool := filepath.Join(helper, spoolDirName)
		names := []string{"Studio", "Studio", "Workshop", "Workshop"}
		changedGroup := group
		if road == "first-message lookup" || road == "history" {
			changedGroup = other
		}

		check := func(eventCount int) {
			var got []named
			for _, record := range readAllHandoverRecords(t, spool) {
				if record.ChatName != "" && record.Text == "" {
					got = append(got, named{record.ChatJID, record.ChatName})
				}
			}
			want := []named{{group.String(), "Studio"}}
			if eventCount >= 3 {
				want = append(want, named{changedGroup.String(), "Workshop"})
			}
			if !reflect.DeepEqual(got, want) {
				t.Errorf("%s after %d events: standalone names = %v, want %v", road, eventCount, got, want)
			}
		}

		if road == "joined groups" {
			// Each connect seeds asynchronously. Under Ruling 3, every capturing
			// start also replays one name record per approved chat in the snapshot.
			expected := [][]named{
				{{group.String(), "Studio"}},
				{{group.String(), "Studio"}, {group.String(), "Studio"}},
				{{group.String(), "Studio"}, {group.String(), "Studio"}, {group.String(), "Studio"}, {group.String(), "Workshop"}},
				{{group.String(), "Studio"}, {group.String(), "Studio"}, {group.String(), "Studio"}, {group.String(), "Workshop"}, {group.String(), "Workshop"}},
			}
			for i, name := range names {
				runDoorCapture(t, helper, scope, time.Now, testVolume, func(c *scriptedProviderClient, stop chan struct{}) {
					c.joined = []*types.GroupInfo{groupInfo(group, name)}
					c.onConnect = func(c *scriptedProviderClient) error {
						c.emit(&events.Connected{})
						close(stop)
						return nil
					}
				})
				var got []named
				for _, record := range readAllHandoverRecords(t, spool) {
					if record.ChatName != "" && record.Text == "" {
						got = append(got, named{record.ChatJID, record.ChatName})
					}
				}
				if !reflect.DeepEqual(got, expected[i]) {
					t.Errorf("%s after %d events: standalone names = %v, want %v", road, i+1, got, expected[i])
				}
			}
			continue
		}

		runDoorCapture(t, helper, scope, time.Now, testVolume, func(c *scriptedProviderClient, stop chan struct{}) {
			c.onConnect = func(c *scriptedProviderClient) error {
				for i, name := range names {
					switch road {
					case "first-message lookup":
						// This lookup only learns previously unknown groups.
						// Repeated messages exercise the unchanged-name case.
						jid := group
						if i >= 2 {
							jid = changedGroup
						}
						c.groups[jid] = groupInfo(jid, name)
						c.emit(textEvent(jid, fmt.Sprintf("lookup-%d", i), "made-up group text"))
					case "history":
						conversation := historyConversation(group.String(), fmt.Sprintf("history-%d", i))
						conversation.Name = proto.String(name)
						conversations := []*waHistorySync.Conversation{conversation}
						if i >= 2 {
							// The same history fills the other group's name and leaves Studio intact.
							otherConversation := historyConversation(changedGroup.String(), fmt.Sprintf("history-other-%d", i))
							otherConversation.Name = proto.String(name)
							conversations = append(conversations, otherConversation)
						}
						c.emit(&events.HistorySync{Data: &waHistorySync.HistorySync{
							Conversations: conversations,
						}})
					case "group info":
						c.emit(&events.GroupInfo{JID: group, Name: &types.GroupName{Name: name}})
					}
				}
				close(stop)
				return nil
			}
		})
		check(len(names))
	}
}
