package main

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
	diskFloorShare         = 20
	diskWatchInterval      = time.Minute
)

var (
	defaultVolumeSpace        = volumeSpace
	diskCheckEveryBytes int64 = 64 * 1024 * 1024
	errWaitingForDisk         = errors.New("waiting for disk space")
)

const waitingSchemaSQL = `CREATE TABLE IF NOT EXISTS media_waiting (
	seq INTEGER PRIMARY KEY AUTOINCREMENT, chat_jid TEXT NOT NULL, msg_id TEXT NOT NULL, entry_json TEXT NOT NULL, UNIQUE(chat_jid, msg_id)
);
CREATE INDEX IF NOT EXISTS idx_media_waiting_chat ON media_waiting(chat_jid);`

func diskFloor(total uint64) uint64 { return max(total/diskFloorShare, diskFloorMinBytes) }

type waitingMediaEntry struct {
	ID, ChatJID, ChatAltJID, ChatAltSource                         string
	SenderJID, SenderAltJID, SenderAltSource                       string
	SenderName, SenderContactName                                  string
	FromMe                                                         bool
	Timestamp, MediaType, MediaMime                                string
	MediaDurationSeconds                                           uint32
	MediaSizeBytes                                                 int64
	MediaKey, MediaDirectPath, MediaFileSHA256, MediaFileEncSHA256 string
	MediaKeyTimestamp                                              int64
}

type waitingMediaRow struct {
	seq   int64
	entry waitingMediaEntry
}

func waitingEntryFor(rec spoolRecord, media capturableMedia, seconds uint32) waitingMediaEntry {
	enc := base64.StdEncoding.EncodeToString
	return waitingMediaEntry{
		ID: rec.ID, ChatJID: rec.ChatJID, ChatAltJID: rec.ChatAltJID, ChatAltSource: rec.ChatAltSource,
		SenderJID: rec.SenderJID, SenderAltJID: rec.SenderAltJID, SenderAltSource: rec.SenderAltSource,
		SenderName: rec.SenderName, SenderContactName: rec.SenderContactName, FromMe: rec.FromMe,
		Timestamp: rec.Timestamp, MediaType: rec.MediaType, MediaMime: media.GetMimetype(),
		MediaDurationSeconds: seconds, MediaSizeBytes: int64(media.GetFileLength()),
		MediaKey: enc(media.GetMediaKey()), MediaDirectPath: media.GetDirectPath(),
		MediaFileSHA256: enc(media.GetFileSHA256()), MediaFileEncSHA256: enc(media.GetFileEncSHA256()),
		MediaKeyTimestamp: media.GetMediaKeyTimestamp(),
	}
}

type mediaFloor struct {
	stateDir, dir, dbPath, leaf string
	pageSize                    int
	onRowsRead                  func(int)
	space                       func(dir string) (free, total uint64, err error)
	status                      *captureStatus
	onRoom                      func()
	onWrite                     func(string)
	mu, drainMu                 sync.Mutex
	db                          *sql.DB
	metFloor                    bool
}

func newMediaFloor(stateDir string) *mediaFloor {
	return &mediaFloor{
		stateDir: stateDir, dir: filepath.Join(stateDir, spoolDirName, "media"),
		dbPath: filepath.Join(stateDir, waitingDBName), pageSize: defaultWaitingPageSize, space: defaultVolumeSpace,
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
	if n > 0 {
		return n
	}
	return defaultWaitingPageSize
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
	for _, name := range []string{waitingDBName, waitingDBName + "-wal", waitingDBName + "-shm", waitingDBName + "-journal"} {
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
	if err == nil {
		q.db = db
	}
	return db, err
}
func emptyWaitingStore(stateDir string, onRowsRead func(int)) error {
	db, err := openWaitingSQLite(stateDir, false)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) && onRowsRead != nil {
			onRowsRead(0)
		}
		return ignoreNotExist(err)
	}
	_, execErr := db.Exec("DELETE FROM media_waiting")
	closeErr := db.Close()
	if onRowsRead != nil {
		onRowsRead(0)
	}
	return errors.Join(execErr, closeErr)
}
func (q *mediaFloor) hasRoom(dir string) bool {
	if q == nil || q.space == nil {
		return true
	}
	ancestor, err := existingAncestor(dir)
	if err != nil {
		log.Printf("olympus-whatsapp-bridge: stat disk space ancestor %s: %v", dir, err)
		q.status.recordError()
		return true
	}
	free, total, err := q.space(ancestor)
	if err != nil {
		log.Printf("olympus-whatsapp-bridge: check disk space %s: %v", ancestor, err)
		q.status.recordError()
		return true
	}
	return total == 0 || free >= diskFloor(total)
}
func existingAncestor(dir string) (string, error) {
	for cur := dir; ; cur = filepath.Dir(cur) {
		if _, err := os.Stat(cur); err == nil || filepath.Dir(cur) == cur {
			return cur, ignoreNotExist(err)
		} else if !errors.Is(err, os.ErrNotExist) {
			return "", err
		}
	}
}
func (q *mediaFloor) noteWaiting() {
	if q != nil {
		q.mu.Lock()
		q.metFloor = true
		q.mu.Unlock()
		q.status.setMediaWaiting(true)
	}
}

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
	_, err = db.Exec(`INSERT OR REPLACE INTO media_waiting (chat_jid, msg_id, entry_json) VALUES (?, ?, ?)`,
		entry.ChatJID, entry.ID, string(encoded))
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
	q.status.setMediaWaiting(true)
	return nil
}

func (q *mediaFloor) readWaitingPage(afterSeq int64, limit int) ([]waitingMediaRow, error) {
	q.mu.Lock()
	db, err := q.openDBLocked(false)
	if err != nil {
		q.mu.Unlock()
		return nil, ignoreNotExist(err)
	}
	rows, err := db.Query(`SELECT seq, entry_json FROM media_waiting WHERE seq > ? ORDER BY seq ASC LIMIT ?`, afterSeq, limit)
	if err != nil {
		q.mu.Unlock()
		return nil, err
	}
	var page []waitingMediaRow
	var scanErr error
	stepped := 0
	for rows.Next() {
		stepped++
		var row waitingMediaRow
		var raw string
		if scanErr = rows.Scan(&row.seq, &raw); scanErr != nil {
			break
		}
		if scanErr = json.Unmarshal([]byte(raw), &row.entry); scanErr != nil {
			break
		}
		page = append(page, row)
	}
	rerr := rows.Err()
	closeReadOnly(rows)
	q.mu.Unlock()
	q.observeRows(stepped)
	if scanErr != nil {
		return nil, scanErr
	}
	return page, rerr
}

func (q *mediaFloor) deleteWaitingRow(seq int64, chatJID, msgID string) error {
	q.mu.Lock()
	db, err := q.openDBLocked(false)
	if err != nil {
		q.mu.Unlock()
		return ignoreNotExist(err)
	}
	_, execErr := db.Exec("DELETE FROM media_waiting WHERE seq = ? AND chat_jid = ? AND msg_id = ?", seq, chatJID, msgID)
	q.mu.Unlock()
	q.observeRows(0)
	return execErr
}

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
func (q *mediaFloor) look() {
	room := q.hasRoom(q.dir)
	q.mu.Lock()
	if room {
		q.metFloor = false
	}
	waiting, onRoom := q.metFloor, q.onRoom
	q.mu.Unlock()
	if room && onRoom != nil {
		onRoom()
		q.mu.Lock()
		waiting = q.metFloor
		q.mu.Unlock()
	}
	q.status.setMediaWaiting(waiting)
}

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
	if store == nil || (store.decideScope == nil && store.allow == nil) {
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
func (store *audioMediaStore) connectedNow() bool {
	return store == nil || store.isConnected == nil || store.isConnected()
}

func (store *audioMediaStore) drainWaiting(ctx context.Context, emit func(spoolRecord) error) {
	if store == nil || store.floor == nil || store.downloader == nil || !store.connectedNow() {
		return
	}
	store.floor.drainMu.Lock()
	defer store.floor.drainMu.Unlock()
	retire := func(row waitingMediaRow) bool {
		if err := store.floor.deleteWaitingRow(row.seq, row.entry.ChatJID, row.entry.ID); err != nil {
			log.Printf("olympus-whatsapp-bridge: waiting_media_retire_failed%s", safeErrDetail(err))
			store.floor.status.recordError()
			return false
		}
		return true
	}
	pageSize, afterSeq, hitFloor := store.floor.waitingPageSize(), int64(0), !store.floor.hasRoom(store.dir)
	for ctx.Err() == nil && store.connectedNow() {
		page, err := store.floor.readWaitingPage(afterSeq, pageSize)
		if err != nil {
			log.Printf("olympus-whatsapp-bridge: waiting_media_read_failed%s", safeErrDetail(err))
			store.floor.status.recordError()
			break
		}
		for _, row := range page {
			afterSeq = row.seq
			if ctx.Err() != nil || !store.connectedNow() {
				break
			}
			e := row.entry
			if dec := store.entryScope(e.ChatJID); dec == scopeNo {
				if !store.connectedNow() || !retire(row) {
					return
				}
				continue
			} else if dec == scopeUnknown {
				store.floor.status.recordError()
				continue
			}
			if hitFloor || !store.floor.hasRoom(store.dir) {
				hitFloor = true
				continue
			}
			target := store.forMediaType(e.MediaType)
			if target == nil || e.MediaDirectPath == "" {
				if !retire(row) {
					return
				}
				continue
			}
			path, size, derr := target.downloadPath(ctx, e.ChatJID, e.ID, e.MediaMime, waitingMediaRequest(e))
			if errors.Is(derr, errWaitingForDisk) {
				hitFloor = true
				continue
			}
			if derr != nil {
				if !store.connectedNow() || ctx.Err() != nil {
					return
				}
				if permanentDownloadError(derr) {
					if !retire(row) {
						return
					}
				} else {
					log.Printf("olympus-whatsapp-bridge: waiting_media_fetch_failed%s", safeErrDetail(derr))
					store.floor.status.recordError()
				}
				continue
			}
			if emit != nil {
				err := emit(spoolRecord{
					RecordVersion: spoolRecordVersion, ID: e.ID, ChatJID: e.ChatJID,
					ChatAltJID: e.ChatAltJID, ChatAltSource: e.ChatAltSource,
					SenderJID: e.SenderJID, SenderAltJID: e.SenderAltJID, SenderAltSource: e.SenderAltSource,
					SenderName: e.SenderName, SenderContactName: e.SenderContactName, FromMe: e.FromMe,
					Timestamp: e.Timestamp, MediaType: e.MediaType, MediaPath: path, MediaMime: e.MediaMime,
					MediaDurationSeconds: e.MediaDurationSeconds, MediaSizeBytes: size, DownloadStatus: "ok",
				})
				if err != nil {
					store.floor.status.recordError()
					return
				}
			}
			if !retire(row) {
				return
			}
		}
		if len(page) < pageSize {
			break
		}
	}
	store.floor.mu.Lock()
	store.floor.metFloor = hitFloor
	store.floor.mu.Unlock()
	store.floor.status.setMediaWaiting(hitFloor)
}

func permanentDownloadError(err error) bool {
	var httpErr whatsmeow.DownloadHTTPError
	if errors.As(err, &httpErr) && httpErr.Response != nil &&
		(httpErr.Response.StatusCode == 403 || httpErr.Response.StatusCode == 404 || httpErr.Response.StatusCode == 410) {
		return true
	}
	for _, p := range []error{
		whatsmeow.ErrNoURLPresent, whatsmeow.ErrUnknownMediaType, whatsmeow.ErrMediaNotAvailableOnPhone,
		whatsmeow.ErrInvalidMediaHMAC, whatsmeow.ErrInvalidMediaEncSHA256, whatsmeow.ErrInvalidMediaSHA256,
		whatsmeow.ErrInvalidUnencryptedMediaSHA256,
	} {
		if errors.Is(err, p) {
			return true
		}
	}
	return false
}

type mediaRequest struct {
	directPath                      string
	encSHA256, fileSHA256, mediaKey []byte
	mediaType                       whatsmeow.MediaType
}

func requestOf(media whatsmeow.DownloadableMessage) mediaRequest {
	r := mediaRequest{
		directPath: media.GetDirectPath(), encSHA256: media.GetFileEncSHA256(),
		fileSHA256: media.GetFileSHA256(), mediaKey: media.GetMediaKey(), mediaType: whatsmeow.GetMediaType(media),
	}
	if r.encSHA256 == nil {
		r.mediaKey = nil
	}
	return r
}
func waitingMediaRequest(entry waitingMediaEntry) mediaRequest {
	dec := func(v string) []byte {
		if raw, err := base64.StdEncoding.DecodeString(v); err == nil && len(raw) > 0 {
			return raw
		}
		return nil
	}
	mt := whatsmeow.MediaAudio
	if entry.MediaType == "image" {
		mt = whatsmeow.MediaImage
	} else if entry.MediaType == "video" || entry.MediaType == "video_note" {
		mt = whatsmeow.MediaVideo
	}
	r := mediaRequest{
		directPath: entry.MediaDirectPath, encSHA256: dec(entry.MediaFileEncSHA256),
		fileSHA256: dec(entry.MediaFileSHA256), mediaKey: dec(entry.MediaKey), mediaType: mt,
	}
	if r.encSHA256 == nil {
		r.mediaKey = nil
	}
	return r
}
