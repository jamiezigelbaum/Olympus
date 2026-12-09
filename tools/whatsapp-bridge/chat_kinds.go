package main

import (
	"context"
	"sync"

	"go.mau.fi/whatsmeow/types"
)

const (
	chatKindDM        = "dm"
	chatKindGroup     = "group"
	chatKindCommunity = "community"
	kindTokenPrefix   = "kind:"
)

type scopeDecision int

const (
	scopeNo scopeDecision = iota
	scopeYes
	scopeUnknown
)

func validChatKind(k string) bool {
	return k == chatKindDM || k == chatKindGroup || k == chatKindCommunity
}
func groupIsCommunity(info *types.GroupInfo) bool {
	return info != nil && (info.IsParent || !info.LinkedParentJID.IsEmpty())
}

type communityLookup func(chat types.JID) (bool, error)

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
	}
	return scopeNo
}

func captureAllowed(chat types.JID, allowed map[string]struct{}, isCommunity communityLookup) bool {
	return decideCaptureScope(chat, allowed, isCommunity) == scopeYes
}

type communityCache struct {
	mu     sync.Mutex
	known  map[string]bool
	lookup func(chat types.JID) (*types.GroupInfo, error)
}

func newCommunityCache(lookup func(chat types.JID) (*types.GroupInfo, error)) *communityCache {
	return &communityCache{known: map[string]bool{}, lookup: lookup}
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

type scopeGate func(chat types.JID) bool
type scopeDecider func(chat types.JID) scopeDecision

func newScopeGate(allowed map[string]struct{}, isCommunity communityLookup) scopeGate {
	return func(chat types.JID) bool { return captureAllowed(chat, allowed, isCommunity) }
}
func newScopeDecider(allowed map[string]struct{}, isCommunity communityLookup) scopeDecider {
	return func(chat types.JID) scopeDecision { return decideCaptureScope(chat, allowed, isCommunity) }
}

var (
	clientCommunitiesMu sync.Mutex
	clientCommunities   = map[providerClient]*communityCache{}
)

func communityLookupFor(ctx context.Context, client providerClient) communityLookup {
	if client == nil {
		return nil
	}
	clientCommunitiesMu.Lock()
	defer clientCommunitiesMu.Unlock()
	cache, ok := clientCommunities[client]
	if !ok {
		cache = newCommunityCache(func(chat types.JID) (*types.GroupInfo, error) { return client.GetGroupInfo(ctx, chat) })
		clientCommunities[client] = cache
	}
	return cache.isCommunity
}
func forgetClientCommunities(client providerClient) {
	if client != nil {
		clientCommunitiesMu.Lock()
		delete(clientCommunities, client)
		clientCommunitiesMu.Unlock()
	}
}
