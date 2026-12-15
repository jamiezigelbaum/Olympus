package main

import (
	"context"
	"encoding/json"
	"errors"
	"log"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"go.mau.fi/whatsmeow/types"
)

const (
	groupNamesFileName     = "group-names.json"
	groupNameErrorCooldown = 5 * time.Minute
	groupNameMaxBytes      = 256
	groupRosterMaxMembers  = 500
)

type groupNamesReceipt struct {
	Version   int               `json:"version"`
	UpdatedAt string            `json:"updated_at"`
	Groups    map[string]string `json:"groups"`
}

type groupNameCache struct {
	mu, persistMu, publishMu sync.Mutex
	names                    map[string]string
	rosters                  map[string]*groupRosterSnapshot
	failed                   map[string]time.Time
	spoolDir, leaf           string
	loaded                   bool
	lookup                   func(chat types.JID) (*types.GroupInfo, error)
	listJoined               func() ([]*types.GroupInfo, error)
	allow                    scopeGate
	publish                  func(spoolRecord)
	status                   *captureStatus
	now                      func() time.Time
	onWrite                  func(string)
}

func newGroupNameCache(spoolDir string, lookup func(types.JID) (*types.GroupInfo, error), listJoined func() ([]*types.GroupInfo, error)) *groupNameCache {
	c := &groupNameCache{
		names: map[string]string{}, rosters: map[string]*groupRosterSnapshot{}, failed: map[string]time.Time{},
		spoolDir: spoolDir, lookup: lookup, listJoined: listJoined, now: time.Now,
	}
	c.loadFromDisk()
	return c
}

func snapshotGroupRoster(info *types.GroupInfo, syncedAtMS int64) *groupRosterSnapshot {
	if info == nil || len(info.Participants) == 0 {
		return nil
	}
	complete := len(info.Participants) <= groupRosterMaxMembers
	limit := len(info.Participants)
	if limit > groupRosterMaxMembers {
		limit = groupRosterMaxMembers
	}
	parts := make([]groupParticipantRecord, 0, limit)
	for i := 0; i < limit; i++ {
		p := info.Participants[i]
		jid := normalizeChatJID(p.JID.ToNonAD().String())
		phoneJID := ""
		if p.PhoneNumber.User != "" {
			phoneJID = normalizeChatJID(p.PhoneNumber.ToNonAD().String())
		}
		lid := ""
		if p.LID.User != "" {
			lid = normalizeChatJID(p.LID.ToNonAD().String())
		}
		if jid == "" && phoneJID == "" && lid == "" {
			continue
		}
		role := "member"
		if p.IsSuperAdmin {
			role = "owner"
		} else if p.IsAdmin {
			role = "admin"
		}
		parts = append(parts, groupParticipantRecord{
			JID:         jid,
			PhoneJID:    phoneJID,
			LID:         lid,
			DisplayName: sanitizeGroupName(p.DisplayName),
			Role:        role,
		})
	}
	if len(parts) == 0 {
		return nil
	}
	return &groupRosterSnapshot{
		Participants:   parts,
		RosterComplete: complete,
		SyncedAtMS:     syncedAtMS,
	}
}

func rostersEqual(a, b *groupRosterSnapshot) bool {
	if a == nil || b == nil {
		return a == b
	}
	if a.RosterComplete != b.RosterComplete || len(a.Participants) != len(b.Participants) {
		return false
	}
	for i := range a.Participants {
		if a.Participants[i] != b.Participants[i] {
			return false
		}
	}
	return true
}

func sanitizeGroupName(raw string) string {
	return sanitizePreviewField(strings.Join(strings.Fields(raw), " "), groupNameMaxBytes)
}
func (c *groupNameCache) attachSpoolDir(spoolDir string) {
	if spoolDir == "" {
		return
	}
	c.mu.Lock()
	if c.spoolDir == "" {
		c.spoolDir = spoolDir
	}
	shouldLoad := !c.loaded && c.spoolDir != ""
	c.mu.Unlock()
	if shouldLoad {
		c.loadFromDisk()
	}
}

func (c *groupNameCache) loadFromDisk() {
	c.mu.Lock()
	dir, status := c.spoolDir, c.status
	if dir == "" || c.loaded {
		c.mu.Unlock()
		return
	}
	c.loaded = true
	c.mu.Unlock()

	raw, err := os.ReadFile(filepath.Join(dir, groupNamesFileName))
	if err != nil {
		if !errors.Is(err, os.ErrNotExist) {
			log.Printf("olympus-whatsapp-bridge: read group names snapshot: %v", err)
			status.recordError()
		}
		return
	}
	var receipt groupNamesReceipt
	if err := json.Unmarshal(raw, &receipt); err != nil {
		log.Printf("olympus-whatsapp-bridge: decode group names snapshot: %v", err)
		status.recordError()
		return
	}
	if len(receipt.Groups) == 0 {
		return
	}
	c.mu.Lock()
	for jid, name := range receipt.Groups {
		if key, clean := normalizeChatJID(jid), sanitizeGroupName(name); key != "" && clean != "" && c.names[key] == "" {
			c.names[key] = clean
		}
	}
	c.mu.Unlock()
}
func (c *groupNameCache) persistSnapshot() {
	c.persistMu.Lock()
	defer c.persistMu.Unlock()
	c.mu.Lock()
	dir, leaf, onWrite, clock, status := c.spoolDir, c.leaf, c.onWrite, c.now, c.status
	if dir == "" || len(c.names) == 0 {
		c.mu.Unlock()
		return
	}
	snapshot := make(map[string]string, len(c.names))
	for k, v := range c.names {
		snapshot[k] = v
	}
	c.mu.Unlock()
	payload, err := json.Marshal(groupNamesReceipt{Version: 1, UpdatedAt: clock().UTC().Format(time.RFC3339), Groups: snapshot})
	if err != nil {
		log.Printf("olympus-whatsapp-bridge: encode group names snapshot: %v", err)
		status.recordError()
		return
	}
	if err := writeFileAtomicInDir(dir, leaf, groupNamesFileName, append(payload, '\n'), hookFor(onWrite, "group_names")); err != nil {
		log.Printf("olympus-whatsapp-bridge: save group names snapshot: %v", err)
		status.recordError()
	}
}
func (c *groupNameCache) publishChat(chat types.JID) {
	if c == nil || chat.Server != types.GroupServer || chat.User == "" {
		return
	}
	c.mu.Lock()
	allow, publish := c.allow, c.publish
	c.mu.Unlock()
	if publish == nil || (allow != nil && !allow(chat)) {
		return
	}
	key := normalizeChatJID(chat.String())
	c.publishMu.Lock()
	defer c.publishMu.Unlock()
	c.mu.Lock()
	name, roster, clock, pub := c.names[key], c.rosters[key], c.now, c.publish
	c.mu.Unlock()
	if (name != "" || roster != nil) && pub != nil {
		pub(newGroupNameRecord(chat, name, roster, clock))
	}
}
func (c *groupNameCache) remember(chat types.JID, rawName string) { c.save(chat, rawName, true) }
func (c *groupNameCache) fill(chat types.JID, rawName string)     { c.save(chat, rawName, false) }
func (c *groupNameCache) rememberInfo(info *types.GroupInfo) {
	if info == nil || info.JID.Server != types.GroupServer || info.JID.User == "" {
		return
	}
	c.remember(info.JID, info.Name)
	key := normalizeChatJID(info.JID.String())
	c.mu.Lock()
	clock := c.now
	if clock == nil {
		clock = time.Now
	}
	next := snapshotGroupRoster(info, clock().UTC().UnixMilli())
	changed := next != nil && !rostersEqual(c.rosters[key], next)
	if changed {
		c.rosters[key] = next
	}
	c.mu.Unlock()
	if changed {
		c.publishChat(info.JID)
	}
}
func (c *groupNameCache) save(chat types.JID, rawName string, replace bool) {
	if chat.Server != types.GroupServer || chat.User == "" {
		return
	}
	clean := sanitizeGroupName(rawName)
	if clean == "" {
		return
	}
	key := normalizeChatJID(chat.String())
	c.mu.Lock()
	if cur := c.names[key]; cur == clean || (!replace && cur != "") {
		c.mu.Unlock()
		return
	}
	c.names[key] = clean
	delete(c.failed, key)
	onWrite := c.onWrite
	c.mu.Unlock()
	c.persistSnapshot()
	if onWrite != nil {
		onWrite("group_names_after_write")
	}
	c.publishChat(chat)
}
func (c *groupNameCache) knownChats() []types.JID {
	if c == nil {
		return nil
	}
	c.mu.Lock()
	keys := make([]string, 0, len(c.names))
	for k := range c.names {
		keys = append(keys, k)
	}
	c.mu.Unlock()
	sort.Strings(keys)
	out := make([]types.JID, 0, len(keys))
	for _, k := range keys {
		if chat, err := types.ParseJID(k); err == nil && chat.Server == types.GroupServer && chat.User != "" {
			out = append(out, chat)
		}
	}
	return out
}

func (c *groupNameCache) publishApprovedChats(chats []types.JID) {
	for _, chat := range chats {
		c.publishChat(chat)
	}
}
func (c *groupNameCache) seedFromJoined() {
	if c.listJoined == nil {
		return
	}
	groups, err := c.listJoined()
	if err != nil {
		log.Printf("olympus-whatsapp-bridge: list joined groups: %v", err)
		c.status.recordError()
		return
	}
	for _, group := range groups {
		if group != nil {
			c.rememberInfo(group)
		}
	}
}

func (c *groupNameCache) nameFor(chat types.JID) string {
	if chat.Server != types.GroupServer || chat.User == "" {
		return ""
	}
	key := normalizeChatJID(chat.String())
	c.mu.Lock()
	if name, ok := c.names[key]; ok {
		c.mu.Unlock()
		return name
	}
	if failedAt, failed := c.failed[key]; failed && c.now().Sub(failedAt) < groupNameErrorCooldown {
		c.mu.Unlock()
		return ""
	}
	lookup := c.lookup
	c.mu.Unlock()
	if lookup == nil {
		return ""
	}
	info, err := lookup(chat)
	if err != nil || info == nil {
		if err != nil {
			log.Printf("olympus-whatsapp-bridge: lookup group name: %v", err)
			c.status.recordError()
		}
		c.mu.Lock()
		c.failed[key] = c.now()
		c.mu.Unlock()
		return ""
	}
	c.rememberInfo(info)
	c.mu.Lock()
	name := c.names[key]
	c.mu.Unlock()
	return name
}

var (
	clientGroupNamesMu sync.Mutex
	clientGroupNames   = map[providerClient]*groupNameCache{}
)

func groupNamesFor(ctx context.Context, client providerClient, spoolDir string) *groupNameCache {
	if client == nil {
		return nil
	}
	clientGroupNamesMu.Lock()
	cache, ok := clientGroupNames[client]
	if !ok {
		cache = newGroupNameCache(spoolDir,
			func(chat types.JID) (*types.GroupInfo, error) { return client.GetGroupInfo(ctx, chat) },
			func() ([]*types.GroupInfo, error) { return client.GetJoinedGroups(ctx) },
		)
		clientGroupNames[client] = cache
	}
	clientGroupNamesMu.Unlock()
	if spoolDir != "" {
		cache.attachSpoolDir(spoolDir)
	}
	return cache
}

func forgetClientGroupNames(client providerClient) {
	if client != nil {
		clientGroupNamesMu.Lock()
		delete(clientGroupNames, client)
		clientGroupNamesMu.Unlock()
	}
}
