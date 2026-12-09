package main

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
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

// groupNameCache resolves WhatsApp group subjects (@g.us) once per group and
// persists the JID -> name map into spool/group-names.json (0600) so Olympus
// can both label live messages and backfill already-indexed group messages.
type groupNameCache struct {
	mu         sync.Mutex
	names      map[string]string
	failed     map[string]time.Time
	spoolDir   string
	loaded     bool
	lookup     func(chat types.JID) (*types.GroupInfo, error)
	listJoined func() ([]*types.GroupInfo, error)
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

func (c *groupNameCache) persistSnapshot(snapshot map[string]string, dir string) {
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
	_ = writeFileAtomicInDir(dir, groupNamesFileName, payload, beforeRename)
}

func (c *groupNameCache) cloneNamesLocked() map[string]string {
	out := make(map[string]string, len(c.names))
	for k, v := range c.names {
		out[k] = v
	}
	return out
}

type namedGroup struct {
	JID  types.JID
	Name string
}

func (c *groupNameCache) remember(chat types.JID, rawName string) {
	_, _ = c.rememberChanged(chat, rawName)
}

func (c *groupNameCache) rememberChanged(chat types.JID, rawName string) (string, bool) {
	if chat.Server != types.GroupServer || chat.User == "" {
		return "", false
	}
	clean := sanitizeGroupName(rawName)
	if clean == "" {
		return "", false
	}
	key := normalizeChatJID(chat.String())
	c.mu.Lock()
	if c.names[key] == clean {
		c.mu.Unlock()
		return clean, false
	}
	c.names[key] = clean
	delete(c.failed, key)
	snapshot := c.cloneNamesLocked()
	dir := c.spoolDir
	c.mu.Unlock()
	c.persistSnapshot(snapshot, dir)
	return clean, true
}

func (c *groupNameCache) seedFromJoined() []namedGroup {
	if c.listJoined == nil {
		return nil
	}
	groups, err := c.listJoined()
	if err != nil || len(groups) == 0 {
		return nil
	}
	c.mu.Lock()
	changed := false
	var updates []namedGroup
	for _, group := range groups {
		if group == nil || group.JID.Server != types.GroupServer || group.JID.User == "" {
			continue
		}
		clean := sanitizeGroupName(group.Name)
		if clean == "" {
			continue
		}
		key := normalizeChatJID(group.JID.String())
		if c.names[key] != clean {
			c.names[key] = clean
			delete(c.failed, key)
			changed = true
			updates = append(updates, namedGroup{JID: group.JID, Name: clean})
		}
	}
	var snapshot map[string]string
	dir := c.spoolDir
	if changed || (dir != "" && len(c.names) > 0) {
		snapshot = c.cloneNamesLocked()
	}
	c.mu.Unlock()
	if len(snapshot) > 0 {
		c.persistSnapshot(snapshot, dir)
	}
	return updates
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
	clean := sanitizeGroupName(info.Name)
	c.mu.Lock()
	delete(c.failed, key)
	if clean != "" {
		c.names[key] = clean
		snapshot := c.cloneNamesLocked()
		dir := c.spoolDir
		c.mu.Unlock()
		c.persistSnapshot(snapshot, dir)
		return clean
	}
	c.mu.Unlock()
	return ""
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
