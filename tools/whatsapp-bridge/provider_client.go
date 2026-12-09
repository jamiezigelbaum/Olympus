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

type providerClient interface {
	mediaDownloader
	AddEventHandler(handler whatsmeow.EventHandler) uint32
	AddEventHandlerWithSuccessStatus(handler whatsmeow.EventHandlerWithSuccessStatus) uint32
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
	SetDisableManualHistorySyncReceipt(disabled bool)
	SendProtocolMessageReceipt(ctx context.Context, id types.MessageID, kind types.ReceiptType) error
}

type whatsmeowClientAdapter struct{ *whatsmeow.Client }

func wrapWhatsmeowClient(client *whatsmeow.Client) providerClient {
	if client == nil {
		return nil
	}
	return &whatsmeowClientAdapter{client}
}

func (a *whatsmeowClientAdapter) DeviceID() *types.JID {
	if a.Store == nil {
		return nil
	}
	return a.Store.ID
}
func (a *whatsmeowClientAdapter) OwnPN() types.JID {
	if a.Store == nil {
		return types.JID{}
	}
	return a.Store.GetJID()
}
func (a *whatsmeowClientAdapter) OwnLID() types.JID {
	if a.Store == nil {
		return types.JID{}
	}
	return a.Store.GetLID()
}
func (a *whatsmeowClientAdapter) Contacts() contactLookup {
	if a.Store == nil {
		return nil
	}
	return a.Store.Contacts
}
func (a *whatsmeowClientAdapter) AllContacts(ctx context.Context) (map[types.JID]types.ContactInfo, error) {
	if a.Store == nil || a.Store.Contacts == nil {
		return map[types.JID]types.ContactInfo{}, nil
	}
	return a.Store.Contacts.GetAllContacts(ctx)
}
func (a *whatsmeowClientAdapter) LIDs() lidLookup {
	if a.Store == nil {
		return nil
	}
	return a.Store.LIDs
}
func (a *whatsmeowClientAdapter) SetManualHistorySyncDownload(manual bool) {
	a.ManualHistorySyncDownload = manual
}
func (a *whatsmeowClientAdapter) SetDisableManualHistorySyncReceipt(disabled bool) {
	a.DisableManualHistorySyncReceipt = disabled
}
