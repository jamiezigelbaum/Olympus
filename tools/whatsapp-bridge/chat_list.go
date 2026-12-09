package main

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"sort"
	"strings"
	"time"

	"go.mau.fi/whatsmeow/store/sqlstore"
	"go.mau.fi/whatsmeow/types"
	waLog "go.mau.fi/whatsmeow/util/log"
)

type availableChat struct {
	ChatScope string `json:"chat_scope"`
	Kind      string `json:"kind"`
	Title     string `json:"title"`
}

type availableChats struct {
	Event    string          `json:"event"`
	Coverage string          `json:"coverage"`
	Dialogs  []availableChat `json:"dialogs"`
}

func runListChatsMode(ctx context.Context, container *sqlstore.Container, stateDir string) error {
	return runListChatsModeWith(ctx, container, stateDir, "", defaultBridgeDeps())
}
func runListChatsModeWith(ctx context.Context, container *sqlstore.Container, stateDir, runLeaf string, deps bridgeDeps) error {
	device, err := container.GetFirstDevice(ctx)
	if err != nil {
		return errors.New("session_store_failed")
	}
	if device == nil || device.ID == nil {
		return errors.New("session_not_paired")
	}
	client := deps.newClient(device, waLog.Noop)
	keepHistoryForCapture(ctx, client, stateDir, runLeaf, deps.writeHook, nil, nil)
	defer client.Disconnect()
	stopCancellation := context.AfterFunc(ctx, client.Disconnect)
	defer stopCancellation()
	if err := client.ConnectContext(ctx); err != nil {
		return errors.New("connect_failed")
	}
	if !waitForPairingAuthentication(ctx, func() bool { return client.IsConnected() && client.IsLoggedIn() }, 20*time.Second) {
		return errors.New("authorization_not_confirmed")
	}
	contacts, err := client.AllContacts(ctx)
	if err != nil {
		return errors.New("contact_list_failed")
	}
	groups, err := client.GetJoinedGroups(ctx)
	if err != nil {
		return errors.New("group_list_failed")
	}
	if err := json.NewEncoder(os.Stdout).Encode(chatListReceipt(contacts, groups)); err != nil {
		return errors.New("chat_list_output_failed")
	}
	return nil
}

func chatListReceipt(contacts map[types.JID]types.ContactInfo, groups []*types.GroupInfo) availableChats {
	byScope := make(map[string]availableChat)
	add := func(jid types.JID, kind, title string) {
		if jid.User == "" {
			return
		}
		for _, c := range jid.User {
			if (c < '0' || c > '9') && !(jid.Server == types.GroupServer && c == '-') {
				return
			}
		}
		scope := "whatsapp.personal:chat:" + normalizeChatJID(jid.String())
		byScope[scope] = availableChat{ChatScope: scope, Kind: kind, Title: sanitizePreviewField(strings.Join(strings.Fields(title), " "), 256)}
	}
	for jid, c := range contacts {
		if jid.Server == types.DefaultUserServer || jid.Server == types.HiddenUserServer {
			title := c.FullName
			for _, cand := range []string{c.FirstName, c.PushName, c.BusinessName} {
				if title == "" {
					title = cand
				}
			}
			add(jid, "dm", title)
		}
	}
	for _, g := range groups {
		if g != nil && g.JID.Server == types.GroupServer {
			kind := chatKindGroup
			if groupIsCommunity(g) {
				kind = chatKindCommunity
			}
			add(g.JID, kind, g.Name)
		}
	}
	dialogs := make([]availableChat, 0, len(byScope))
	for _, d := range byScope {
		dialogs = append(dialogs, d)
	}
	sort.Slice(dialogs, func(i, j int) bool { return dialogs[i].ChatScope < dialogs[j].ChatScope })
	return availableChats{Event: "dialogs", Coverage: "contacts_and_joined_groups", Dialogs: dialogs}
}
