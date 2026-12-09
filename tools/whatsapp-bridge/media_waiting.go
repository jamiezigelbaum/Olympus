package main

// Every message and every piece of media is kept (owner, 2026-10-26); the
// one safeguard is for the computer itself: a floor of free space on the
// volume the media folders are on, the larger of diskFloorMinBytes and
// diskFloorShare of the volume.
//
//   - A download is not started below the floor, and one already running
//     stops when the volume falls below it (the temp writer checks as it
//     writes). Its message is still handed over at once with
//     download_status "waiting_for_disk" and NO media keys, hashes, or
//     direct path on the record.
//   - Keys stay inside the helper: the bridge keeps its own waiting list
//     beside session.db (media-waiting.json, mode 0600, no message text),
//     fetches waiting media when disk room returns and at startup, and hands
//     over a follow-up record for the same message id naming the completed
//     hand-over media file.
//   - The capture status receipt says media is waiting for disk space, with
//     no count, while media is waiting and the volume is below the floor.

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"time"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/types"
)

const (
	mediaWaitingStatus   = "waiting_for_disk"
	mediaWaitingFileName = "media-waiting.json"
	diskFloorMinBytes    = 5 * 1024 * 1024 * 1024
	diskFloorShare       = 20 // one twentieth: 5% of the volume
	// How often the status looks again whether the volume has room.
	diskWatchInterval = time.Minute
)

// The volume a new floor reads (tests give it one with room).
var defaultVolumeSpace = volumeSpace

// How many bytes a download writes between two checks of the floor.
var diskCheckEveryBytes int64 = 64 * 1024 * 1024

var errWaitingForDisk = errors.New("waiting for disk space")

// diskFloor is the free space the volume keeps: the larger of 5 GB and 5% of it.
func diskFloor(total uint64) uint64 {
	share := total / diskFloorShare
	if share > diskFloorMinBytes {
		return share
	}
	return diskFloorMinBytes
}

// waitingMediaEntry is kept in the helper's own waiting list beside session.db.
// It carries only what the bridge needs to download the media later and hand
// over a follow-up record for the same message id: never message text.
type waitingMediaEntry struct {
	ID                   string `json:"id"`
	ChatJID              string `json:"chat_jid"`
	ChatAltJID           string `json:"chat_alt_jid,omitempty"`
	ChatAltSource        string `json:"chat_alt_source,omitempty"`
	ChatName             string `json:"chat_name,omitempty"`
	SenderJID            string `json:"sender_jid"`
	SenderAltJID         string `json:"sender_alt_jid,omitempty"`
	SenderAltSource      string `json:"sender_alt_source,omitempty"`
	SenderName           string `json:"sender_name,omitempty"`
	SenderContactName    string `json:"sender_contact_name,omitempty"`
	FromMe               bool   `json:"from_me"`
	Timestamp            string `json:"timestamp"`
	MediaType            string `json:"media_type"`
	MediaMime            string `json:"media_mime,omitempty"`
	MediaDurationSeconds uint32 `json:"media_duration_seconds,omitempty"`
	MediaSizeBytes       int64  `json:"media_size_bytes,omitempty"`
	MediaKey             string `json:"media_key,omitempty"`
	MediaDirectPath      string `json:"media_direct_path"`
	MediaFileSHA256      string `json:"media_file_sha256,omitempty"`
	MediaFileEncSHA256   string `json:"media_file_enc_sha256,omitempty"`
	MediaKeyTimestamp    int64  `json:"media_key_timestamp,omitempty"`
}

func waitingEntryFor(rec spoolRecord, media capturableMedia, seconds uint32) waitingMediaEntry {
	return waitingMediaEntry{
		ID:                   rec.ID,
		ChatJID:              rec.ChatJID,
		ChatAltJID:           rec.ChatAltJID,
		ChatAltSource:        rec.ChatAltSource,
		ChatName:             rec.ChatName,
		SenderJID:            rec.SenderJID,
		SenderAltJID:         rec.SenderAltJID,
		SenderAltSource:      rec.SenderAltSource,
		SenderName:           rec.SenderName,
		SenderContactName:    rec.SenderContactName,
		FromMe:               rec.FromMe,
		Timestamp:            rec.Timestamp,
		MediaType:            rec.MediaType,
		MediaMime:            media.GetMimetype(),
		MediaDurationSeconds: seconds,
		MediaSizeBytes:       int64(media.GetFileLength()),
		MediaKey:             base64.StdEncoding.EncodeToString(media.GetMediaKey()),
		MediaDirectPath:      media.GetDirectPath(),
		MediaFileSHA256:      base64.StdEncoding.EncodeToString(media.GetFileSHA256()),
		MediaFileEncSHA256:   base64.StdEncoding.EncodeToString(media.GetFileEncSHA256()),
		MediaKeyTimestamp:    media.GetMediaKeyTimestamp(),
	}
}

// mediaFloor is the one floor the three media stores share, plus the bridge's
// own persisted waiting list beside session.db.
type mediaFloor struct {
	dir         string
	waitingPath string
	leaf        string
	space       func(dir string) (free uint64, total uint64, err error)
	status      *captureStatus
	onRoom      func()
	onWrite     func(string)
	mu          sync.Mutex
	// A capture or a download met the floor since the volume last had room.
	metFloor bool
	drainMu  sync.Mutex
}

func newMediaFloor(stateDir string) *mediaFloor {
	f := &mediaFloor{
		dir:         filepath.Join(stateDir, spoolDirName, "media"),
		waitingPath: filepath.Join(stateDir, mediaWaitingFileName),
		space:       defaultVolumeSpace,
	}
	if len(f.loadWaiting()) > 0 {
		f.metFloor = true
	}
	return f
}

// hasRoom says whether the volume holding dir is above the floor. A volume
// whose space cannot be read is never paused for it.
func (q *mediaFloor) hasRoom(dir string) bool {
	if q == nil || q.space == nil {
		return true
	}
	free, total, err := q.space(existingAncestor(dir))
	if err != nil || total == 0 {
		return true
	}
	return free >= diskFloor(total)
}

func existingAncestor(dir string) string {
	for current := dir; ; current = filepath.Dir(current) {
		if _, err := os.Stat(current); err == nil || filepath.Dir(current) == current {
			return current
		}
	}
}

// noteWaiting is told when a capture or a download met the floor: the status says so.
func (q *mediaFloor) noteWaiting() {
	if q == nil {
		return
	}
	q.mu.Lock()
	q.metFloor = true
	q.mu.Unlock()
	if q.status != nil {
		q.status.setMediaWaiting(true)
	}
}

// addWaiting persists one media fetch entry beside session.db (no message text).
func (q *mediaFloor) addWaiting(entry waitingMediaEntry) {
	if q == nil || q.waitingPath == "" || entry.ID == "" {
		return
	}
	q.mu.Lock()
	entries := q.loadWaitingLocked()
	replaced := false
	for i := range entries {
		if entries[i].ID == entry.ID && entries[i].ChatJID == entry.ChatJID {
			entries[i] = entry
			replaced = true
			break
		}
	}
	if !replaced {
		entries = append(entries, entry)
	}
	q.saveWaitingLocked(entries)
	q.metFloor = true
	q.mu.Unlock()
	if q.status != nil {
		q.status.setMediaWaiting(true)
	}
}

func (q *mediaFloor) loadWaiting() []waitingMediaEntry {
	if q == nil || q.waitingPath == "" {
		return nil
	}
	q.mu.Lock()
	defer q.mu.Unlock()
	return q.loadWaitingLocked()
}

func (q *mediaFloor) loadWaitingLocked() []waitingMediaEntry {
	if q.waitingPath == "" {
		return nil
	}
	raw, err := os.ReadFile(q.waitingPath)
	if err != nil {
		return nil
	}
	var entries []waitingMediaEntry
	if err := json.Unmarshal(raw, &entries); err != nil {
		return nil
	}
	return entries
}

func (q *mediaFloor) saveWaitingLocked(entries []waitingMediaEntry) {
	if q.waitingPath == "" {
		return
	}
	if len(entries) == 0 {
		_ = removeBridgeOwned(filepath.Dir(q.waitingPath), removeRootStateFile, nil, "", []string{mediaWaitingFileName})
		return
	}
	if err := os.MkdirAll(filepath.Dir(q.waitingPath), 0o700); err != nil {
		return
	}
	payload, err := json.Marshal(entries)
	if err != nil {
		return
	}
	var beforeRename func()
	if q.onWrite != nil {
		beforeRename = func() { q.onWrite("media_waiting") }
	}
	_ = writeFileAtomicInDir(filepath.Dir(q.waitingPath), q.leaf, filepath.Base(q.waitingPath), append(payload, '\n'), beforeRename)
}

// watch clears the status and fetches waiting media once the volume has room
// again, every interval until ctx ends.
func (q *mediaFloor) watch(ctx context.Context) {
	if q == nil {
		return
	}
	ticker := time.NewTicker(diskWatchInterval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			q.look()
		}
	}
}

// look says in the status whether media waits for disk space and triggers
// waiting downloads when room returns.
func (q *mediaFloor) look() {
	room := q.hasRoom(q.dir)
	q.mu.Lock()
	if room {
		q.metFloor = false
	}
	waiting := q.metFloor
	onRoom := q.onRoom
	q.mu.Unlock()
	if room && onRoom != nil {
		onRoom()
		q.mu.Lock()
		waiting = q.metFloor
		q.mu.Unlock()
	}
	if q.status != nil {
		q.status.setMediaWaiting(waiting)
	}
}

// forMediaType is the store a spooled media type saves into.
func (store *audioMediaStore) forMediaType(mediaType string) *audioMediaStore {
	if store == nil {
		return nil
	}
	switch mediaType {
	case "image":
		return store.images
	case "video", "video_note":
		return store.video
	case "audio":
		return store
	}
	return nil
}

func (store *audioMediaStore) entryAllowed(chatJID string) bool {
	if store == nil || store.allow == nil {
		return true
	}
	chat, err := types.ParseJID(chatJID)
	if err != nil || chat.IsEmpty() {
		return false
	}
	return store.allow(chat)
}

// pruneWaiting removes entries in media-waiting.json for chats outside the
// scope in force at startup before any deferred download can run.
func (store *audioMediaStore) pruneWaiting() {
	if store == nil || store.floor == nil || store.allow == nil {
		return
	}
	store.floor.mu.Lock()
	entries := store.floor.loadWaitingLocked()
	var kept []waitingMediaEntry
	changed := false
	for _, entry := range entries {
		if store.entryAllowed(entry.ChatJID) {
			kept = append(kept, entry)
		} else {
			changed = true
		}
	}
	if changed {
		store.floor.saveWaitingLocked(kept)
		if len(kept) == 0 {
			store.floor.metFloor = false
		}
	}
	waiting := store.floor.metFloor
	store.floor.mu.Unlock()
	if changed && store.floor.status != nil {
		store.floor.status.setMediaWaiting(waiting)
	}
}

// drainWaiting fetches media from the helper's waiting list once disk room is
// available, handing over a follow-up record for each completed file (same
// message id, helper-relative path inside the hand-over, no keys).
func (store *audioMediaStore) drainWaiting(ctx context.Context, emit func(spoolRecord)) {
	if store == nil || store.floor == nil || store.downloader == nil {
		return
	}
	store.floor.drainMu.Lock()
	defer store.floor.drainMu.Unlock()

	store.pruneWaiting()
	if !store.floor.hasRoom(store.dir) {
		store.floor.noteWaiting()
		return
	}
	entries := store.floor.loadWaiting()
	if len(entries) == 0 {
		return
	}

	var remaining []waitingMediaEntry
	hitFloor := false
	for i, entry := range entries {
		if ctx.Err() != nil {
			remaining = append(remaining, entries[i:]...)
			break
		}
		if !store.entryAllowed(entry.ChatJID) {
			continue
		}
		target := store.forMediaType(entry.MediaType)
		if target == nil || entry.MediaDirectPath == "" {
			continue
		}
		path, size, err := target.downloadPath(ctx, entry.ChatJID, entry.ID, entry.MediaMime, waitingMediaRequest(entry))
		if errors.Is(err, errWaitingForDisk) {
			hitFloor = true
			remaining = append(remaining, entries[i:]...)
			break
		}
		if err != nil {
			if !permanentDownloadError(err) {
				remaining = append(remaining, entry)
			}
			continue
		}
		followUp := spoolRecord{
			RecordVersion:        spoolRecordVersion,
			ID:                   entry.ID,
			ChatJID:              entry.ChatJID,
			ChatAltJID:           entry.ChatAltJID,
			ChatAltSource:        entry.ChatAltSource,
			ChatName:             entry.ChatName,
			SenderJID:            entry.SenderJID,
			SenderAltJID:         entry.SenderAltJID,
			SenderAltSource:      entry.SenderAltSource,
			SenderName:           entry.SenderName,
			SenderContactName:    entry.SenderContactName,
			FromMe:               entry.FromMe,
			Timestamp:            entry.Timestamp,
			MediaType:            entry.MediaType,
			MediaPath:            path,
			MediaMime:            entry.MediaMime,
			MediaDurationSeconds: entry.MediaDurationSeconds,
			MediaSizeBytes:       size,
			DownloadStatus:       "ok",
		}
		if emit != nil {
			emit(followUp)
		}
	}

	store.floor.mu.Lock()
	// Preserve any entries added concurrently while we were downloading.
	current := store.floor.loadWaitingLocked()
	processed := make(map[string]struct{}, len(entries))
	for _, e := range entries {
		processed[e.ChatJID+"\x00"+e.ID] = struct{}{}
	}
	for _, e := range current {
		if _, seen := processed[e.ChatJID+"\x00"+e.ID]; !seen {
			remaining = append(remaining, e)
		}
	}
	store.floor.saveWaitingLocked(remaining)
	store.floor.metFloor = hitFloor
	store.floor.mu.Unlock()
	if store.floor.status != nil {
		store.floor.status.setMediaWaiting(hitFloor)
	}
}

// permanentDownloadError says whether a download can never succeed (its
// media gone from WhatsApp's servers, or not what its hashes say); any other
// failure is passing, and the media keeps waiting.
func permanentDownloadError(err error) bool {
	var httpErr whatsmeow.DownloadHTTPError
	if errors.As(err, &httpErr) && httpErr.Response != nil {
		switch httpErr.Response.StatusCode {
		case 403, 404, 410:
			return true
		}
	}
	for _, permanent := range []error{
		whatsmeow.ErrNoURLPresent, whatsmeow.ErrUnknownMediaType, whatsmeow.ErrMediaNotAvailableOnPhone,
		whatsmeow.ErrInvalidMediaHMAC, whatsmeow.ErrInvalidMediaEncSHA256, whatsmeow.ErrInvalidMediaSHA256,
		whatsmeow.ErrInvalidUnencryptedMediaSHA256,
	} {
		if errors.Is(err, permanent) {
			return true
		}
	}
	return false
}

// mediaRequest is what a download needs: where the media is and the keys to open it.
type mediaRequest struct {
	directPath string
	encSHA256  []byte
	fileSHA256 []byte
	mediaKey   []byte
	mediaType  whatsmeow.MediaType
}

func requestOf(media whatsmeow.DownloadableMessage) mediaRequest {
	request := mediaRequest{
		directPath: media.GetDirectPath(),
		encSHA256:  media.GetFileEncSHA256(),
		fileSHA256: media.GetFileSHA256(),
		mediaKey:   media.GetMediaKey(),
		mediaType:  whatsmeow.GetMediaType(media),
	}
	// As whatsmeow's DownloadToFile: media with a key but no encrypted hash is not encrypted.
	if request.encSHA256 == nil && request.mediaKey != nil {
		request.mediaKey = nil
	}
	return request
}

// waitingMediaRequest decodes a persisted waitingMediaEntry for redownload.
func waitingMediaRequest(entry waitingMediaEntry) mediaRequest {
	decode := func(value string) []byte {
		if value == "" {
			return nil
		}
		raw, err := base64.StdEncoding.DecodeString(value)
		if err != nil || len(raw) == 0 {
			return nil
		}
		return raw
	}
	request := mediaRequest{
		directPath: entry.MediaDirectPath,
		encSHA256:  decode(entry.MediaFileEncSHA256),
		fileSHA256: decode(entry.MediaFileSHA256),
		mediaKey:   decode(entry.MediaKey),
	}
	switch entry.MediaType {
	case "image":
		request.mediaType = whatsmeow.MediaImage
	case "video", "video_note":
		request.mediaType = whatsmeow.MediaVideo
	default:
		request.mediaType = whatsmeow.MediaAudio
	}
	if request.encSHA256 == nil && request.mediaKey != nil {
		request.mediaKey = nil
	}
	return request
}
