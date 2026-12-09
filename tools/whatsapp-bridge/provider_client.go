package main

import (
	"context"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/proto/waHistorySync"
	"go.mau.fi/whatsmeow/proto/waWeb"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
)

// providerClient is the narrow seam between the bridge's modes and the
// WhatsApp provider client. Production wraps *whatsmeow.Client; tests supply a
// scripted providerClient to drive run() with nothing between main and the
// bridge's walls.
type providerClient interface {
	mediaDownloader
	AddEventHandler(handler whatsmeow.EventHandler) uint32
	RemoveEventHandler(id uint32) bool
	Connect() error
	ConnectContext(ctx context.Context) error
	Disconnect()
	IsConnected() bool
	IsLoggedIn() bool
	Logout(ctx context.Context) error
	DeviceID() *types.JID
	OwnPN() types.JID
	OwnLID() types.JID
	Contacts() contactLookup
	AllContacts(ctx context.Context) (map[types.JID]types.ContactInfo, error)
	LIDs() lidLookup
	GetGroupInfo(ctx context.Context, jid types.JID) (*types.GroupInfo, error)
	GetJoinedGroups(ctx context.Context) ([]*types.GroupInfo, error)
	ParseWebMessage(chat types.JID, web *waWeb.WebMessageInfo) (*events.Message, error)
	DownloadHistorySync(ctx context.Context, notif *waE2E.HistorySyncNotification, storeToDisk bool) (*waHistorySync.HistorySync, error)
	DeleteMedia(ctx context.Context, mediaType whatsmeow.MediaType, directPath string, fileEncSHA256 []byte, encHandle string) error
	SetManualHistorySyncDownload(manual bool)
}

type whatsmeowClientAdapter struct {
	client *whatsmeow.Client
}

func wrapWhatsmeowClient(client *whatsmeow.Client) providerClient {
	if client == nil {
		return nil
	}
	return &whatsmeowClientAdapter{client: client}
}

func (a *whatsmeowClientAdapter) AddEventHandler(handler whatsmeow.EventHandler) uint32 {
	return a.client.AddEventHandler(handler)
}

func (a *whatsmeowClientAdapter) RemoveEventHandler(id uint32) bool {
	return a.client.RemoveEventHandler(id)
}

func (a *whatsmeowClientAdapter) Connect() error {
	return a.client.Connect()
}

func (a *whatsmeowClientAdapter) ConnectContext(ctx context.Context) error {
	return a.client.ConnectContext(ctx)
}

func (a *whatsmeowClientAdapter) Disconnect() {
	a.client.Disconnect()
}

func (a *whatsmeowClientAdapter) IsConnected() bool {
	return a.client.IsConnected()
}

func (a *whatsmeowClientAdapter) IsLoggedIn() bool {
	return a.client.IsLoggedIn()
}

func (a *whatsmeowClientAdapter) Logout(ctx context.Context) error {
	return a.client.Logout(ctx)
}

func (a *whatsmeowClientAdapter) DeviceID() *types.JID {
	if a.client.Store == nil {
		return nil
	}
	return a.client.Store.ID
}

func (a *whatsmeowClientAdapter) OwnPN() types.JID {
	if a.client.Store == nil {
		return types.JID{}
	}
	return a.client.Store.GetJID()
}

func (a *whatsmeowClientAdapter) OwnLID() types.JID {
	if a.client.Store == nil {
		return types.JID{}
	}
	return a.client.Store.GetLID()
}

func (a *whatsmeowClientAdapter) Contacts() contactLookup {
	if a.client.Store == nil {
		return nil
	}
	return a.client.Store.Contacts
}

func (a *whatsmeowClientAdapter) AllContacts(ctx context.Context) (map[types.JID]types.ContactInfo, error) {
	if a.client.Store == nil || a.client.Store.Contacts == nil {
		return map[types.JID]types.ContactInfo{}, nil
	}
	return a.client.Store.Contacts.GetAllContacts(ctx)
}

func (a *whatsmeowClientAdapter) LIDs() lidLookup {
	if a.client.Store == nil {
		return nil
	}
	return a.client.Store.LIDs
}

func (a *whatsmeowClientAdapter) GetGroupInfo(ctx context.Context, jid types.JID) (*types.GroupInfo, error) {
	return a.client.GetGroupInfo(ctx, jid)
}

func (a *whatsmeowClientAdapter) GetJoinedGroups(ctx context.Context) ([]*types.GroupInfo, error) {
	return a.client.GetJoinedGroups(ctx)
}

func (a *whatsmeowClientAdapter) ParseWebMessage(chat types.JID, web *waWeb.WebMessageInfo) (*events.Message, error) {
	return a.client.ParseWebMessage(chat, web)
}

func (a *whatsmeowClientAdapter) DownloadHistorySync(ctx context.Context, notif *waE2E.HistorySyncNotification, storeToDisk bool) (*waHistorySync.HistorySync, error) {
	return a.client.DownloadHistorySync(ctx, notif, storeToDisk)
}

func (a *whatsmeowClientAdapter) DeleteMedia(ctx context.Context, mediaType whatsmeow.MediaType, directPath string, fileEncSHA256 []byte, encHandle string) error {
	return a.client.DeleteMedia(ctx, mediaType, directPath, fileEncSHA256, encHandle)
}

func (a *whatsmeowClientAdapter) SetManualHistorySyncDownload(manual bool) {
	a.client.ManualHistorySyncDownload = manual
}

func (a *whatsmeowClientAdapter) DownloadMediaWithPathToFile(
	ctx context.Context,
	directPath string,
	encFileHash, fileHash, mediaKey []byte,
	mediaType whatsmeow.MediaType,
	mmsType string,
	allowNoHash bool,
	file whatsmeow.File,
) error {
	return a.client.DownloadMediaWithPathToFile(ctx, directPath, encFileHash, fileHash, mediaKey, mediaType, mmsType, allowNoHash, file)
}
