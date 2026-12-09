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
//   - Keys stay inside the helper: media waiting for disk room lives in the
//     bridge's own SQLite file beside session.db (media-waiting.db, mode 0600,
//     no message text), never loaded whole into memory (Rule 8). Adding is one
//     insert, fetching reads bounded pages, finishing is one delete, pruning
//     by scope is one SQL statement (or paged distinct-group prune when a
//     community lookup is required), and unlink empties the table.
//   - The capture status receipt says media is waiting for disk space, with
//     no count, while media is waiting and the volume is below the floor.

import (
	"context"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/types"
)

const (
	mediaWaitingStatus     = "waiting_for_disk"
	defaultWaitingPageSize = 64
	diskFloorMinBytes      = 5 * 1024 * 1024 * 1024
	diskFloorShare         = 20 // one twentieth: 5% of the volume
	// How often the status looks again whether the volume has room.
	diskWatchInterval = time.Minute
)

// The volume a new floor reads (tests give it one with room).
var defaultVolumeSpace = volumeSpace

// How many bytes a download writes between two checks of the floor.
var diskCheckEveryBytes int64 = 64 * 1024 * 1024

var errWaitingForDisk = errors.New("waiting for disk space")

const waitingSchemaSQL = `
CREATE TABLE IF NOT EXISTS media_waiting (
	seq INTEGER PRIMARY KEY AUTOINCREMENT,
	chat_jid TEXT NOT NULL,
	msg_id TEXT NOT NULL,
	entry_json TEXT NOT NULL,
	UNIQUE(chat_jid, msg_id)
);
CREATE INDEX IF NOT EXISTS idx_media_waiting_chat ON media_waiting(chat_jid);
`

// diskFloor is the free space the volume keeps: the larger of 5 GB and 5% of it.
func diskFloor(total uint64) uint64 {
	share := total / diskFloorShare
	if share > diskFloorMinBytes {
		return share
	}
	return diskFloorMinBytes
}

// waitingMediaEntry is kept in the helper's own SQLite waiting table beside
// session.db. It carries only what the bridge needs to download the media
// later and hand over a follow-up record for the same message id: never text.
type waitingMediaEntry struct {
	ID                   string
	ChatJID              string
	ChatAltJID           string
	ChatAltSource        string
	ChatName             string
	SenderJID            string
	SenderAltJID         string
	SenderAltSource      string
	SenderName           string
	SenderContactName    string
	FromMe               bool
	Timestamp            string
	MediaType            string
	MediaMime            string
	MediaDurationSeconds uint32
	MediaSizeBytes       int64
	MediaKey             string
	MediaDirectPath      string
	MediaFileSHA256      string
	MediaFileEncSHA256   string
	MediaKeyTimestamp    int64
}

type waitingMediaRow struct {
	seq   int64
	entry waitingMediaEntry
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

// mediaFloor is the one floor the three media stores share, plus the handle to
// the bridge's SQLite waiting table beside session.db.
type mediaFloor struct {
	stateDir   string
	dir        string
	dbPath     string
	leaf       string
	pageSize   int
	onRowsRead func(int)
	space      func(dir string) (free uint64, total uint64, err error)
	status     *captureStatus
	onRoom     func()
	onWrite    func(string)

	mu       sync.Mutex
	db       *sql.DB
	metFloor bool
	drainMu  sync.Mutex
}

func newMediaFloor(stateDir string) *mediaFloor {
	return &mediaFloor{
		stateDir: stateDir,
		dir:      filepath.Join(stateDir, spoolDirName, "media"),
		dbPath:   filepath.Join(stateDir, waitingDBName),
		pageSize: defaultWaitingPageSize,
		space:    defaultVolumeSpace,
	}
}

func (q *mediaFloor) configureWaiting(pageSize int, onRowsRead func(int)) {
	if q == nil {
		return
	}
	q.mu.Lock()
	if pageSize > 0 {
		q.pageSize = pageSize
	}
	q.onRowsRead = onRowsRead
	q.mu.Unlock()
}

func (q *mediaFloor) close() {
	if q == nil {
		return
	}
	q.mu.Lock()
	db := q.db
	q.db = nil
	q.mu.Unlock()
	if db != nil {
		_ = db.Close()
	}
}

func (q *mediaFloor) observeRows(n int) {
	if q == nil {
		return
	}
	q.mu.Lock()
	fn := q.onRowsRead
	q.mu.Unlock()
	if fn != nil {
		fn(n)
	}
}

func (q *mediaFloor) waitingPageSize() int {
	if q == nil {
		return defaultWaitingPageSize
	}
	q.mu.Lock()
	n := q.pageSize
	q.mu.Unlock()
	if n <= 0 {
		return defaultWaitingPageSize
	}
	return n
}

func openWaitingSQLite(stateDir string, create bool) (*sql.DB, error) {
	if stateDir == "" || !canWriteRootFile(waitingDBName) {
		return nil, os.ErrNotExist
	}
	stateRoot, err := openHelperDirRoot(stateDir)
	if err != nil {
		return nil, err
	}
	defer stateRoot.Close()
	for _, name := range []string{
		waitingDBName,
		waitingDBName + "-wal",
		waitingDBName + "-shm",
		waitingDBName + "-journal",
	} {
		if err := checkRegularOrAbsent(stateRoot, name); err != nil {
			return nil, err
		}
	}
	if !create {
		if _, err := stateRoot.Lstat(waitingDBName); err != nil {
			return nil, err
		}
	}
	dbPath := filepath.Join(stateDir, waitingDBName)
	db, err := sql.Open("sqlite3", "file:"+dbPath+"?_busy_timeout=5000")
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	if create {
		if _, err := db.Exec(waitingSchemaSQL); err != nil {
			_ = db.Close()
			return nil, err
		}
		_ = os.Chmod(dbPath, 0o600)
	}
	return db, nil
}

func (q *mediaFloor) openDBLocked(create bool) (*sql.DB, error) {
	if q.db != nil {
		return q.db, nil
	}
	db, err := openWaitingSQLite(q.stateDir, create)
	if err != nil {
		return nil, err
	}
	q.db = db
	return db, nil
}

// emptyWaitingStore clears every row from media-waiting.db on --unlink with
// one statement (Ruling 5).
func emptyWaitingStore(stateDir string, onRowsRead func(int)) {
	db, err := openWaitingSQLite(stateDir, false)
	if err != nil {
		if onRowsRead != nil && errors.Is(err, os.ErrNotExist) {
			onRowsRead(0)
		}
		return
	}
	defer db.Close()
	_, _ = db.Exec("DELETE FROM media_waiting")
	if onRowsRead != nil {
		onRowsRead(0)
	}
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

func (q *mediaFloor) hasWaiting() bool {
	if q == nil || q.stateDir == "" {
		return false
	}
	q.mu.Lock()
	db, err := q.openDBLocked(false)
	if err != nil {
		q.mu.Unlock()
		return false
	}
	rows, qerr := db.Query("SELECT 1 FROM media_waiting LIMIT 1")
	stepped := 0
	found := false
	if qerr == nil {
		for rows.Next() {
			stepped++
			found = true
		}
		_ = rows.Close()
	}
	q.mu.Unlock()
	q.observeRows(stepped)
	return found
}

// addWaiting persists one media fetch entry into media-waiting.db with one
// INSERT statement (never message text, never loading the table whole).
func (q *mediaFloor) addWaiting(entry waitingMediaEntry) {
	if q == nil || q.stateDir == "" || entry.ID == "" {
		return
	}
	encoded, err := json.Marshal(entry)
	if err != nil {
		return
	}
	q.mu.Lock()
	db, err := q.openDBLocked(true)
	if err != nil {
		q.mu.Unlock()
		return
	}
	onWrite := q.onWrite
	_, err = db.Exec(
		`INSERT INTO media_waiting (chat_jid, msg_id, entry_json) VALUES (?, ?, ?)
		 ON CONFLICT(chat_jid, msg_id) DO UPDATE SET entry_json = excluded.entry_json`,
		entry.ChatJID, entry.ID, string(encoded),
	)
	if err == nil {
		q.metFloor = true
	}
	q.mu.Unlock()
	q.observeRows(0)
	if onWrite != nil {
		onWrite("media_waiting")
	}
	if err == nil && q.status != nil {
		q.status.setMediaWaiting(true)
	}
}

func (q *mediaFloor) readWaitingPage(afterSeq int64, limit int) ([]waitingMediaRow, error) {
	q.mu.Lock()
	db, err := q.openDBLocked(false)
	if err != nil {
		q.mu.Unlock()
		if errors.Is(err, os.ErrNotExist) {
			return nil, nil
		}
		return nil, err
	}
	rows, err := db.Query(
		`SELECT seq, entry_json FROM media_waiting WHERE seq > ? ORDER BY seq ASC LIMIT ?`,
		afterSeq, limit,
	)
	if err != nil {
		q.mu.Unlock()
		return nil, err
	}
	var page []waitingMediaRow
	stepped := 0
	for rows.Next() {
		stepped++
		var row waitingMediaRow
		var raw string
		if serr := rows.Scan(&row.seq, &raw); serr != nil {
			_ = rows.Close()
			q.mu.Unlock()
			q.observeRows(stepped)
			return nil, serr
		}
		if uerr := json.Unmarshal([]byte(raw), &row.entry); uerr == nil {
			page = append(page, row)
		}
	}
	rerr := rows.Err()
	_ = rows.Close()
	q.mu.Unlock()
	q.observeRows(stepped)
	return page, rerr
}

func (q *mediaFloor) deleteWaitingBySeq(seq int64) {
	q.mu.Lock()
	db, err := q.openDBLocked(false)
	if err == nil {
		_, _ = db.Exec("DELETE FROM media_waiting WHERE seq = ?", seq)
	}
	q.mu.Unlock()
	q.observeRows(0)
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

// pruneWaiting removes entries in media-waiting.db for chats outside the scope
// in force at startup before any deferred download can run (Ruling 5).
func (store *audioMediaStore) pruneWaiting() {
	if store == nil || store.floor == nil || (store.allow == nil && store.allowed == nil) {
		return
	}
	q := store.floor
	if store.allowed != nil {
		if _, all := store.allowed["*"]; all {
			return
		}
		store.pruneWaitingBySQL(store.allowed)
	} else {
		store.pruneWaitingPaged("")
	}
	stillWaiting := q.hasWaiting()
	q.mu.Lock()
	if !stillWaiting {
		q.metFloor = false
	}
	waiting := q.metFloor
	q.mu.Unlock()
	if q.status != nil {
		q.status.setMediaWaiting(waiting)
	}
}

func (store *audioMediaStore) pruneWaitingBySQL(allowed map[string]struct{}) {
	q := store.floor
	_, allowDM := allowed[kindTokenPrefix+chatKindDM]
	_, allowGroup := allowed[kindTokenPrefix+chatKindGroup]
	_, allowCommunity := allowed[kindTokenPrefix+chatKindCommunity]

	var exact []any
	for token := range allowed {
		if token != "*" && !strings.HasPrefix(token, kindTokenPrefix) {
			exact = append(exact, token)
		}
	}
	var keepClauses []string
	var args []any
	if len(exact) > 0 {
		placeholders := strings.TrimSuffix(strings.Repeat("?,", len(exact)), ",")
		keepClauses = append(keepClauses, "chat_jid IN ("+placeholders+")")
		args = append(args, exact...)
	}
	if allowDM {
		keepClauses = append(keepClauses, "((chat_jid LIKE '%@s.whatsapp.net' OR chat_jid LIKE '%@lid') AND chat_jid NOT LIKE '@%')")
	}
	if allowGroup || allowCommunity {
		keepClauses = append(keepClauses, "(chat_jid LIKE '%@g.us' AND chat_jid NOT LIKE '@%')")
	}

	q.mu.Lock()
	db, err := q.openDBLocked(false)
	if err != nil {
		q.mu.Unlock()
		return
	}
	if len(keepClauses) == 0 {
		_, _ = db.Exec("DELETE FROM media_waiting")
	} else {
		_, _ = db.Exec("DELETE FROM media_waiting WHERE NOT ("+strings.Join(keepClauses, " OR ")+")", args...)
	}
	q.mu.Unlock()
	q.observeRows(0)

	// When only one of group/community is enabled, page distinct remaining group
	// JIDs so community membership can be checked without loading the table whole.
	if allowGroup != allowCommunity && store.allow != nil {
		store.pruneWaitingPaged("%@g.us")
	}
}

func (store *audioMediaStore) pruneWaitingPaged(likeFilter string) {
	q := store.floor
	pageSize := q.waitingPageSize()
	afterChat := ""
	for {
		q.mu.Lock()
		db, err := q.openDBLocked(false)
		if err != nil {
			q.mu.Unlock()
			return
		}
		var rows *sql.Rows
		if likeFilter != "" {
			rows, err = db.Query(
				"SELECT DISTINCT chat_jid FROM media_waiting WHERE chat_jid LIKE ? AND chat_jid > ? ORDER BY chat_jid ASC LIMIT ?",
				likeFilter, afterChat, pageSize,
			)
		} else {
			rows, err = db.Query(
				"SELECT DISTINCT chat_jid FROM media_waiting WHERE chat_jid > ? ORDER BY chat_jid ASC LIMIT ?",
				afterChat, pageSize,
			)
		}
		if err != nil {
			q.mu.Unlock()
			return
		}
		var chats []string
		stepped := 0
		for rows.Next() {
			stepped++
			var chat string
			if serr := rows.Scan(&chat); serr == nil {
				chats = append(chats, chat)
			}
		}
		_ = rows.Close()
		q.mu.Unlock()
		q.observeRows(stepped)
		if len(chats) == 0 {
			return
		}
		afterChat = chats[len(chats)-1]
		var disallowed []any
		for _, chat := range chats {
			if !store.entryAllowed(chat) {
				disallowed = append(disallowed, chat)
			}
		}
		if len(disallowed) > 0 {
			placeholders := strings.TrimSuffix(strings.Repeat("?,", len(disallowed)), ",")
			q.mu.Lock()
			if db, err := q.openDBLocked(false); err == nil {
				_, _ = db.Exec("DELETE FROM media_waiting WHERE chat_jid IN ("+placeholders+")", disallowed...)
			}
			q.mu.Unlock()
			q.observeRows(0)
		}
		if len(chats) < pageSize {
			return
		}
	}
}

// drainWaiting fetches media from media-waiting.db one bounded page at a time
// once disk room is available, checking scope before each fetch, handing over
// a follow-up record for each completed file (no keys), and deleting finished
// rows one by one.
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

	pageSize := store.floor.waitingPageSize()
	var afterSeq int64
	hitFloor := false
drainPages:
	for {
		if ctx.Err() != nil {
			break
		}
		page, err := store.floor.readWaitingPage(afterSeq, pageSize)
		if err != nil || len(page) == 0 {
			break
		}
		for _, row := range page {
			afterSeq = row.seq
			if ctx.Err() != nil {
				break drainPages
			}
			entry := row.entry
			if !store.entryAllowed(entry.ChatJID) {
				store.floor.deleteWaitingBySeq(row.seq)
				continue
			}
			target := store.forMediaType(entry.MediaType)
			if target == nil || entry.MediaDirectPath == "" {
				store.floor.deleteWaitingBySeq(row.seq)
				continue
			}
			path, size, derr := target.downloadPath(ctx, entry.ChatJID, entry.ID, entry.MediaMime, waitingMediaRequest(entry))
			if errors.Is(derr, errWaitingForDisk) {
				hitFloor = true
				break drainPages
			}
			if derr != nil {
				if permanentDownloadError(derr) {
					store.floor.deleteWaitingBySeq(row.seq)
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
			store.floor.deleteWaitingBySeq(row.seq)
		}
		if len(page) < pageSize {
			break
		}
	}

	store.floor.mu.Lock()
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
