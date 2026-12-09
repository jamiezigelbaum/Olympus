package main

import (
	"context"
	"sync"

	"go.mau.fi/whatsmeow/types"
)

// Chat kinds in an approved capture scope (#1075). A kind token in the
// allowed list ("kind:dm") covers every chat of that kind, including chats
// started after pairing; an exact JID covers that chat only. Choosing chats
// never sets a privacy tier: each message is still judged on its own.
const (
	chatKindDM        = "dm"
	chatKindGroup     = "group"
	chatKindCommunity = "community"
	kindTokenPrefix   = "kind:"
)

// scopeDecision is the three-state result of asking whether a chat belongs to
// the approved scope (Rule 5): yes, no, or not known. Only scopeNo may retire
// a waiting-media row; scopeUnknown fetches nothing and removes nothing.
type scopeDecision int

const (
	scopeNo scopeDecision = iota
	scopeYes
	scopeUnknown
)

// validChatKind is the closed set the bridge can tell apart.
func validChatKind(kind string) bool {
	return kind == chatKindDM || kind == chatKindGroup || kind == chatKindCommunity
}

// groupIsCommunity reports whether a group belongs to a community: the
// community itself (its parent) or a group linked under one.
func groupIsCommunity(info *types.GroupInfo) bool {
	return info != nil && (info.IsParent || !info.LinkedParentJID.IsEmpty())
}

// communityLookup answers whether a group chat belongs to a community.
type communityLookup func(chat types.JID) (bool, error)

// decideCaptureScope decides one chat against the approved scope with three
// distinct answers: scopeYes, scopeNo, or scopeUnknown when a required
// community lookup is unavailable or fails (Rule 5).
func decideCaptureScope(chat types.JID, allowed map[string]struct{}, isCommunity communityLookup) scopeDecision {
	if allowed == nil {
		return scopeYes
	}
	if _, all := allowed["*"]; all {
		return scopeYes
	}
	if _, ok := allowed[chat.String()]; ok {
		return scopeYes
	}
	_, dm := allowed[kindTokenPrefix+chatKindDM]
	_, group := allowed[kindTokenPrefix+chatKindGroup]
	_, community := allowed[kindTokenPrefix+chatKindCommunity]
	switch chat.Server {
	case types.DefaultUserServer, types.HiddenUserServer:
		if dm && chat.User != "" {
			return scopeYes
		}
		return scopeNo
	case types.GroupServer:
		if chat.User == "" || (!group && !community) {
			return scopeNo
		}
		if group && community {
			return scopeYes
		}
		if isCommunity == nil {
			return scopeUnknown
		}
		inCommunity, err := isCommunity(chat)
		if err != nil {
			return scopeUnknown
		}
		if inCommunity == community {
			return scopeYes
		}
		return scopeNo
	}
	return scopeNo
}

// captureAllowed reports whether a chat is definitely approved for immediate
// capture. Both scopeNo and scopeUnknown return false (fail closed without
// fetching or writing); callers that may retire waiting state use
// decideCaptureScope so only scopeNo removes.
func captureAllowed(chat types.JID, allowed map[string]struct{}, isCommunity communityLookup) bool {
	return decideCaptureScope(chat, allowed, isCommunity) == scopeYes
}

// communityCache asks WhatsApp once per group whether it belongs to a
// community, and remembers the answer for the life of the process. A failed
// lookup is not remembered, so the next message asks again.
type communityCache struct {
	mu     sync.Mutex
	known  map[string]bool
	lookup func(chat types.JID) (*types.GroupInfo, error)
}

func newCommunityCache(lookup func(chat types.JID) (*types.GroupInfo, error)) *communityCache {
	return &communityCache{known: make(map[string]bool), lookup: lookup}
}

func (c *communityCache) isCommunity(chat types.JID) (bool, error) {
	key := chat.String()
	c.mu.Lock()
	known, ok := c.known[key]
	c.mu.Unlock()
	if ok {
		return known, nil
	}
	info, err := c.lookup(chat)
	if err != nil {
		return false, err
	}
	answer := groupIsCommunity(info)
	c.mu.Lock()
	c.known[key] = answer
	c.mu.Unlock()
	return answer, nil
}

// scopeGate is the boolean predicate used when deciding whether to capture or
// publish a chat's record right now.
type scopeGate func(chat types.JID) bool

// scopeDecider is the three-state predicate used when deciding whether to
// fetch, keep, or retire a waiting-media row (Rule 5).
type scopeDecider func(chat types.JID) scopeDecision

func newScopeGate(allowed map[string]struct{}, isCommunity communityLookup) scopeGate {
	return func(chat types.JID) bool {
		return captureAllowed(chat, allowed, isCommunity)
	}
}

func newScopeDecider(allowed map[string]struct{}, isCommunity communityLookup) scopeDecider {
	return func(chat types.JID) scopeDecision {
		return decideCaptureScope(chat, allowed, isCommunity)
	}
}

var (
	clientCommunitiesMu sync.Mutex
	clientCommunities   = map[providerClient]*communityCache{}
)

// communityLookupFor is the cached lookup for one capture client, or nil
// without a client (a nil lookup returns scopeUnknown when it is needed).
func communityLookupFor(ctx context.Context, client providerClient) communityLookup {
	if client == nil {
		return nil
	}
	clientCommunitiesMu.Lock()
	defer clientCommunitiesMu.Unlock()
	cache, ok := clientCommunities[client]
	if !ok {
		cache = newCommunityCache(func(chat types.JID) (*types.GroupInfo, error) {
			return client.GetGroupInfo(ctx, chat)
		})
		clientCommunities[client] = cache
	}
	return cache.isCommunity
}

func forgetClientCommunities(client providerClient) {
	if client == nil {
		return
	}
	clientCommunitiesMu.Lock()
	delete(clientCommunities, client)
	clientCommunitiesMu.Unlock()
}
