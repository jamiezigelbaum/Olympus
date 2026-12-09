//go:build darwin || linux

package main

import (
	"path/filepath"
	"testing"
	"time"

	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
)

func TestGroupNameRecordsCaptureTheKnownNameAndPublishRenamesWithoutMessages(t *testing.T) {
	helper := filepath.Join(t.TempDir(), "helper")
	seedPairedSession(t, helper)
	group := types.NewJID("120363000000000001", types.GroupServer)
	runDoorCapture(t, helper, group.String(), time.Now, testVolume, func(c *scriptedProviderClient, stop chan struct{}) {
		c.onConnect = func(c *scriptedProviderClient) error {
			c.emit(textEvent(group, "before-name", "unnamed group message"))
			c.emit(&events.GroupInfo{JID: group, Name: &types.GroupName{Name: "Studio"}})
			c.emit(textEvent(group, "after-name", "named group message"))
			c.emit(&events.GroupInfo{JID: group, Name: &types.GroupName{Name: "Workshop"}})
			close(stop)
			return nil
		}
	})

	type captured struct{ id, name string }
	var got []captured
	for _, record := range readAllHandoverRecords(t, filepath.Join(helper, spoolDirName)) {
		if record.ChatJID != group.String() {
			continue
		}
		id := record.ID
		if record.Text == "" {
			id = "(name record)"
		}
		got = append(got, captured{id, record.ChatName})
	}
	want := []captured{
		{"before-name", ""},
		{"(name record)", "Studio"},
		{"after-name", "Studio"},
		{"(name record)", "Workshop"},
	}
	if len(got) != len(want) {
		t.Fatalf("group records = %v, want %v", got, want)
	}
	for i, record := range got {
		if record != want[i] {
			t.Errorf("group record %d = %v, want %v", i, record, want[i])
		}
	}
}
