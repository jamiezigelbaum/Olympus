package main

import (
	"context"
	"encoding/json"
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
)

type groupNamesReceipt struct {
	Version   int               `json:"version"`
	UpdatedAt string            `json:"updated_at"`
	Groups    map[string]string `json:"groups"`
}

// groupNameCache holds the bridge's own memory of WhatsApp group subjects
// (@g.us), persisted in group-names.json (0600). One writer (remember) changes
// the table and, whenever the value differs from what was held, publishes a
// standalone name record to the hand-over writer.
type groupNameCache struct {
	mu         sync.Mutex
	names      map[string]string
	failed     map[string]time.Time
	spoolDir   string
	leaf       string
	loaded     bool
	lookup     func(chat types.JID) (*types.GroupInfo, error)
	listJoined func() ([]*types.GroupInfo, error)
	allow      scopeGate
	publish    func(spoolRecord)
	now        func() time.Time
	onWrite    func(string)
}

func newGroupNameCache(
	spoolDir string,
	lookup func(chat types.JID) (*types.GroupInfo, error),
	listJoined func() ([]*types.GroupInfo, error),
) *groupNameCache {
	c := &groupNameCache{
		names:      make(map[string]string),
		failed:     make(map[string]time.Time),
		spoolDir:   spoolDir,
		lookup:     lookup,
		listJoined: listJoined,
		now:        time.Now,
	}
	c.loadFromDisk()
	return c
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
	dir := c.spoolDir
	if dir == "" || c.loaded {
		c.mu.Unlock()
		return
	}
	c.loaded = true
	c.mu.Unlock()

	raw, err := os.ReadFile(filepath.Join(dir, groupNamesFileName))
	if err != nil {
		return
	}
	var receipt groupNamesReceipt
	if err := json.Unmarshal(raw, &receipt); err != nil || len(receipt.Groups) == 0 {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	for jid, name := range receipt.Groups {
		key := normalizeChatJID(jid)
		clean := sanitizeGroupName(name)
		if key != "" && clean != "" && c.names[key] == "" {
			c.names[key] = clean
		}
	}
}

func (c *groupNameCache) persistSnapshot(snapshot map[string]string, dir, leaf string) {
	if dir == "" || len(snapshot) == 0 {
		return
	}
	payload, err := json.Marshal(groupNamesReceipt{
		Version:   1,
		UpdatedAt: c.now().UTC().Format(time.RFC3339),
		Groups:    snapshot,
	})
	if err != nil {
		return
	}
	payload = append(payload, '\n')
	var beforeRename func()
	if c.onWrite != nil {
		beforeRename = func() { c.onWrite("group_names") }
	}
	_ = writeFileAtomicInDir(dir, leaf, groupNamesFileName, payload, beforeRename)
}

func (c *groupNameCache) cloneNamesLocked() map[string]string {
	out := make(map[string]string, len(c.names))
	for k, v := range c.names {
		out[k] = v
	}
	return out
}

// remember is the single writer of the group-name table. When the sanitized
// name differs from the value currently held, it persists the snapshot and
// hands a standalone name record to publish.
func (c *groupNameCache) remember(chat types.JID, rawName string) {
	if chat.Server != types.GroupServer || chat.User == "" {
		return
	}
	clean := sanitizeGroupName(rawName)
	if clean == "" {
		return
	}
	key := normalizeChatJID(chat.String())
	c.mu.Lock()
	if c.names[key] == clean {
		c.mu.Unlock()
		return
	}
	c.names[key] = clean
	delete(c.failed, key)
	snapshot := c.cloneNamesLocked()
	dir := c.spoolDir
	leaf := c.leaf
	allow := c.allow
	publish := c.publish
	clock := c.now
	onWrite := c.onWrite
	c.mu.Unlock()
	c.persistSnapshot(snapshot, dir, leaf)
	if onWrite != nil {
		onWrite("group_names_after_write")
	}
	if publish != nil && (allow == nil || allow(chat)) {
		publish(newGroupNameRecord(chat, clean, clock))
	}
}

func (c *groupNameCache) cloneNames() map[string]string {
	if c == nil {
		return nil
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.cloneNamesLocked()
}

// publishApprovedSnapshot publishes one standalone name record for each
// approved chat in the given snapshot (loaded from group-names.json at start,
// Ruling 3) so a kill between writing group-names.json and enqueuing a name
// record never loses the title.
func (c *groupNameCache) publishApprovedSnapshot(snapshot map[string]string, allow scopeGate, publish func(spoolRecord)) {
	if c == nil || publish == nil || len(snapshot) == 0 {
		return
	}
	c.mu.Lock()
	clock := c.now
	c.mu.Unlock()
	keys := make([]string, 0, len(snapshot))
	for k := range snapshot {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		chat, err := types.ParseJID(k)
		if err != nil || chat.Server != types.GroupServer || chat.User == "" {
			continue
		}
		if allow != nil && !allow(chat) {
			continue
		}
		publish(newGroupNameRecord(chat, snapshot[k], clock))
	}
}

func (c *groupNameCache) seedFromJoined() {
	if c.listJoined == nil {
		return
	}
	groups, err := c.listJoined()
	if err != nil || len(groups) == 0 {
		return
	}
	for _, group := range groups {
		if group != nil {
			c.remember(group.JID, group.Name)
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
		c.mu.Lock()
		c.failed[key] = c.now()
		c.mu.Unlock()
		return ""
	}
	c.remember(chat, info.Name)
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
		cache = newGroupNameCache(
			spoolDir,
			func(chat types.JID) (*types.GroupInfo, error) {
				return client.GetGroupInfo(ctx, chat)
			},
			func() ([]*types.GroupInfo, error) {
				return client.GetJoinedGroups(ctx)
			},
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
	if client == nil {
		return
	}
	clientGroupNamesMu.Lock()
	delete(clientGroupNames, client)
	clientGroupNamesMu.Unlock()
}
