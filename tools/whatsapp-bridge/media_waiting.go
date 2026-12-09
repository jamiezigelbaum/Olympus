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
//     INSERT OR REPLACE (advancing seq so an older completion never deletes a
//     newer row), fetching reads bounded pages, scope is asked only while
//     connected in drainWaiting with a three-state decision (yes/no/unknown;
//     only "no" removes), and finishing a fetched row is applied by the ready
//     batch's completion file (Rule 1).
//   - The capture status receipt says media is waiting for disk space, with
//     no count, while media is waiting and the volume is below the floor.

import (
	"context"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"log"
	"os"
	"path/filepath"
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
		if err := db.Close(); err != nil {
			log.Printf("olympus-whatsapp-bridge: close waiting media database: %v", err)
		}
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
	defer closeReadOnly(stateRoot)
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
			return nil, errors.Join(err, db.Close())
		}
		if err := os.Chmod(dbPath, 0o600); err != nil {
			return nil, errors.Join(err, db.Close())
		}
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

// emptyWaitingStore clears every row from media-waiting.db with one statement
// (Rule 6 and Rule 8). Returns an error if the database cannot be opened or
// cleared (Rule 5); an absent database is already empty.
func emptyWaitingStore(stateDir string, onRowsRead func(int)) error {
	db, err := openWaitingSQLite(stateDir, false)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			if onRowsRead != nil {
				onRowsRead(0)
			}
			return nil
		}
		return err
	}
	_, execErr := db.Exec("DELETE FROM media_waiting")
	closeErr := db.Close()
	if onRowsRead != nil {
		onRowsRead(0)
	}
	return errors.Join(execErr, closeErr)
}

// deleteWaitingRowAt deletes one waiting row by sequence number and message
// key (Rule 1), so an older completion can never remove a newer row for the
// same message. Used both by live publish (via mediaFloor) and startup settle.
func deleteWaitingRowAt(stateDir string, floor *mediaFloor, row waitingRowCompletion) error {
	if floor != nil {
		return floor.deleteWaitingRow(row.Seq, row.ChatJID, row.MsgID)
	}
	db, err := openWaitingSQLite(stateDir, false)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	_, execErr := db.Exec(
		"DELETE FROM media_waiting WHERE seq = ? AND chat_jid = ? AND msg_id = ?",
		row.Seq, row.ChatJID, row.MsgID,
	)
	closeErr := db.Close()
	return errors.Join(execErr, closeErr)
}

// hasRoom says whether the volume holding dir is above the floor. A volume
// whose space cannot be read is logged and reported, and never paused for it.
func (q *mediaFloor) hasRoom(dir string) bool {
	if q == nil || q.space == nil {
		return true
	}
	ancestor, aerr := existingAncestor(dir)
	if aerr != nil {
		log.Printf("olympus-whatsapp-bridge: stat disk space ancestor %s: %v", dir, aerr)
		if q.status != nil {
			q.status.recordError()
		}
		return true
	}
	free, total, err := q.space(ancestor)
	if err != nil {
		log.Printf("olympus-whatsapp-bridge: check disk space %s: %v", ancestor, err)
		if q.status != nil {
			q.status.recordError()
		}
		return true
	}
	if total == 0 {
		return true
	}
	return free >= diskFloor(total)
}

func existingAncestor(dir string) (string, error) {
	for current := dir; ; current = filepath.Dir(current) {
		_, err := os.Stat(current)
		if err == nil {
			return current, nil
		}
		if !errors.Is(err, os.ErrNotExist) {
			return "", err
		}
		if filepath.Dir(current) == current {
			return current, nil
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

// addWaiting persists one media fetch entry into media-waiting.db with one
// INSERT OR REPLACE statement (advancing AUTOINCREMENT seq so an older
// completion never deletes a replacement row). Any error is returned to the
// caller rather than swallowed (Rule 5).
func (q *mediaFloor) addWaiting(entry waitingMediaEntry) error {
	if q == nil || q.stateDir == "" || entry.ID == "" {
		return nil
	}
	encoded, err := json.Marshal(entry)
	if err != nil {
		return err
	}
	q.mu.Lock()
	db, err := q.openDBLocked(true)
	if err != nil {
		q.mu.Unlock()
		return err
	}
	onWrite := q.onWrite
	_, err = db.Exec(
		`INSERT OR REPLACE INTO media_waiting (chat_jid, msg_id, entry_json) VALUES (?, ?, ?)`,
		entry.ChatJID, entry.ID, string(encoded),
	)
	if err == nil {
		q.metFloor = true
	}
	q.mu.Unlock()
	q.observeRows(0)
	if err != nil {
		return err
	}
	if onWrite != nil {
		onWrite("media_waiting")
	}
	if q.status != nil {
		q.status.setMediaWaiting(true)
	}
	return nil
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
			closeReadOnly(rows)
			q.mu.Unlock()
			q.observeRows(stepped)
			return nil, serr
		}
		if uerr := json.Unmarshal([]byte(raw), &row.entry); uerr != nil {
			closeReadOnly(rows)
			q.mu.Unlock()
			q.observeRows(stepped)
			return nil, uerr
		}
		page = append(page, row)
	}
	rerr := rows.Err()
	closeReadOnly(rows)
	q.mu.Unlock()
	q.observeRows(stepped)
	return page, rerr
}

func (q *mediaFloor) deleteWaitingRow(seq int64, chatJID, msgID string) error {
	q.mu.Lock()
	db, err := q.openDBLocked(false)
	if err != nil {
		q.mu.Unlock()
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	_, execErr := db.Exec(
		"DELETE FROM media_waiting WHERE seq = ? AND chat_jid = ? AND msg_id = ?",
		seq, chatJID, msgID,
	)
	q.mu.Unlock()
	q.observeRows(0)
	return execErr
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

func (store *audioMediaStore) entryScope(chatJID string) scopeDecision {
	if store == nil {
		return scopeYes
	}
	if store.decideScope == nil && store.allow == nil {
		return scopeYes
	}
	chat, err := types.ParseJID(chatJID)
	if err != nil || chat.IsEmpty() {
		return scopeNo
	}
	if store.decideScope != nil {
		return store.decideScope(chat)
	}
	if store.allow(chat) {
		return scopeYes
	}
	return scopeNo
}

// drainWaiting scans media-waiting.db one bounded page at a time while
// connected. Scope is asked here and nowhere else (Rule 5): only a definite
// scopeNo retires a row; scopeUnknown leaves it untouched; scopeYes fetches
// when disk room is available and attaches a waitingRowCompletion so the ready
// batch retires the row only after ready (Rule 1).
func (store *audioMediaStore) drainWaiting(ctx context.Context, emit func(spoolRecord)) {
	if store == nil || store.floor == nil || store.downloader == nil {
		return
	}
	store.floor.drainMu.Lock()
	defer store.floor.drainMu.Unlock()

	pageSize := store.floor.waitingPageSize()
	var afterSeq int64
	hitFloor := !store.floor.hasRoom(store.dir)
	for {
		if ctx.Err() != nil {
			break
		}
		page, err := store.floor.readWaitingPage(afterSeq, pageSize)
		if err != nil {
			log.Printf("olympus-whatsapp-bridge: read waiting media page: %v", err)
			if store.floor.status != nil {
				store.floor.status.recordError()
			}
			break
		}
		if len(page) == 0 {
			break
		}
		for _, row := range page {
			afterSeq = row.seq
			if ctx.Err() != nil {
				break
			}
			entry := row.entry
			switch store.entryScope(entry.ChatJID) {
			case scopeNo:
				if derr := store.floor.deleteWaitingRow(row.seq, entry.ChatJID, entry.ID); derr != nil {
					log.Printf("olympus-whatsapp-bridge: retire out-of-scope waiting row: %v", derr)
					if store.floor.status != nil {
						store.floor.status.recordError()
					}
					return
				}
				continue
			case scopeUnknown:
				if store.floor.status != nil {
					store.floor.status.recordError()
				}
				continue
			}
			if hitFloor || !store.floor.hasRoom(store.dir) {
				hitFloor = true
				continue
			}
			target := store.forMediaType(entry.MediaType)
			if target == nil || entry.MediaDirectPath == "" {
				if derr := store.floor.deleteWaitingRow(row.seq, entry.ChatJID, entry.ID); derr != nil {
					log.Printf("olympus-whatsapp-bridge: retire invalid waiting row: %v", derr)
					if store.floor.status != nil {
						store.floor.status.recordError()
					}
					return
				}
				continue
			}
			path, size, derr := target.downloadPath(ctx, entry.ChatJID, entry.ID, entry.MediaMime, waitingMediaRequest(entry))
			if errors.Is(derr, errWaitingForDisk) {
				hitFloor = true
				continue
			}
			if derr != nil {
				if permanentDownloadError(derr) {
					if rerr := store.floor.deleteWaitingRow(row.seq, entry.ChatJID, entry.ID); rerr != nil {
						log.Printf("olympus-whatsapp-bridge: retire permanently failed waiting row: %v", rerr)
						if store.floor.status != nil {
							store.floor.status.recordError()
						}
						return
					}
				} else {
					log.Printf("olympus-whatsapp-bridge: waiting media fetch failed: %v", derr)
					if store.floor.status != nil {
						store.floor.status.recordError()
					}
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
				retireWaiting: &waitingRowCompletion{
					Seq:     row.seq,
					ChatJID: entry.ChatJID,
					MsgID:   entry.ID,
				},
			}
			if emit != nil {
				emit(followUp)
			}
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
