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
)

type groupNamesReceipt struct {
	Version   int               `json:"version"`
	UpdatedAt string            `json:"updated_at"`
	Groups    map[string]string `json:"groups"`
}

// groupNameCache holds the bridge's own memory of WhatsApp group subjects
// (@g.us), persisted in group-names.json (0600). One writer (remember) changes
// the table, and one publisher (publishChat) makes every standalone name
// record by reading the table at the moment it writes — callers pass only the
// chat JID, never a name (13:18Z correction).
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
	status     *captureStatus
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
	status := c.status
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
			if status != nil {
				status.recordError()
			}
		}
		return
	}
	var receipt groupNamesReceipt
	if err := json.Unmarshal(raw, &receipt); err != nil {
		log.Printf("olympus-whatsapp-bridge: decode group names snapshot: %v", err)
		if status != nil {
			status.recordError()
		}
		return
	}
	if len(receipt.Groups) == 0 {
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
		log.Printf("olympus-whatsapp-bridge: encode group names snapshot: %v", err)
		if c.status != nil {
			c.status.recordError()
		}
		return
	}
	payload = append(payload, '\n')
	var beforeRename func()
	if c.onWrite != nil {
		beforeRename = func() { c.onWrite("group_names") }
	}
	if err := writeFileAtomicInDir(dir, leaf, groupNamesFileName, payload, beforeRename); err != nil {
		log.Printf("olympus-whatsapp-bridge: save group names snapshot: %v", err)
		if c.status != nil {
			c.status.recordError()
		}
	}
}

func (c *groupNameCache) cloneNamesLocked() map[string]string {
	out := make(map[string]string, len(c.names))
	for k, v := range c.names {
		out[k] = v
	}
	return out
}

// publishChat is the single writer that makes and enqueues every standalone
// chat_name record. Callers pass only the chat JID, never a name: it reads
// the latest name from c.names and enqueues while holding c.mu so an older
// name can never be enqueued after a newer one (13:18Z correction).
func (c *groupNameCache) publishChat(chat types.JID) {
	if c == nil || chat.Server != types.GroupServer || chat.User == "" {
		return
	}
	c.mu.Lock()
	allow := c.allow
	publish := c.publish
	c.mu.Unlock()
	if publish == nil || (allow != nil && !allow(chat)) {
		return
	}
	key := normalizeChatJID(chat.String())
	c.mu.Lock()
	name := c.names[key]
	clock := c.now
	if name != "" && c.publish != nil {
		c.publish(newGroupNameRecord(chat, name, clock))
	}
	c.mu.Unlock()
}

// remember is the single writer of the group-name table. When the sanitized
// name differs from the value currently held, it persists the snapshot and
// asks publishChat to emit the current name for chat.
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
	onWrite := c.onWrite
	c.mu.Unlock()
	c.persistSnapshot(snapshot, dir, leaf)
	if onWrite != nil {
		onWrite("group_names_after_write")
	}
	c.publishChat(chat)
}

// knownChats returns the sorted list of group JIDs currently in the table,
// without copying their names (13:18Z correction).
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
		chat, err := types.ParseJID(k)
		if err == nil && chat.Server == types.GroupServer && chat.User != "" {
			out = append(out, chat)
		}
	}
	return out
}

// publishApprovedChats asks publishChat to emit the current name for each
// chat in chats. Because publishChat reads c.names at emit time under c.mu, a
// startup replay can never publish a stale title after a newer one.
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
		if c.status != nil {
			c.status.recordError()
		}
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
		if err != nil {
			log.Printf("olympus-whatsapp-bridge: lookup group name: %v", err)
			if c.status != nil {
				c.status.recordError()
			}
		}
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
