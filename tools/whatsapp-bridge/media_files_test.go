package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"google.golang.org/protobuf/proto"
)

// streamingDownloader writes `chunk` `times` times, then fails with `err` (when set): a large or broken download.
// `during` runs once, before the first write.
type streamingDownloader struct {
	chunk   []byte
	times   int
	err     error
	written int64
	calls   int
	during  func()
}

func (d *streamingDownloader) DownloadMediaWithPathToFile(_ context.Context, _ string, _, _, _ []byte, _ whatsmeow.MediaType, _ string, _ bool, file whatsmeow.File) error {
	d.calls++
	if d.during != nil {
		d.during()
		d.during = nil
	}
	for i := 0; i < d.times; i++ {
		n, err := file.Write(d.chunk)
		d.written += int64(n)
		if err != nil {
			return err
		}
	}
	return d.err
}

func waitingRowCount(t *testing.T, stateDir string) int {
	t.Helper()
	path := filepath.Join(stateDir, waitingDBName)
	if _, err := os.Stat(path); errors.Is(err, os.ErrNotExist) {
		return 0
	} else if err != nil {
		t.Fatal(err)
	}
	db, err := sql.Open("sqlite3", path+"?mode=ro")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	var count int
	if err := db.QueryRow("SELECT count(*) FROM media_waiting").Scan(&count); err != nil {
		t.Fatal(err)
	}
	return count
}

func stagedMediaInLeaf(t *testing.T, helperDir, leaf, kind string) []string {
	t.Helper()
	if leaf == "" {
		return nil
	}
	dir := filepath.Join(helperDir, spoolDirName, spoolTmpDirName, leaf, "media", kind)
	entries, err := os.ReadDir(dir)
	if err != nil && !os.IsNotExist(err) {
		t.Fatal(err)
	}
	var names []string
	for _, entry := range entries {
		names = append(names, entry.Name())
	}
	return names
}

// spaceOf is a volume with `free` of `total` bytes free, for a store's floor.
func spaceOf(free *uint64, total uint64) func(string) (uint64, uint64, error) {
	return func(string) (uint64, uint64, error) { return *free, total, nil }
}

const testVolume = 200 * 1024 * 1024 * 1024 // 200 GiB: a floor of 10 GiB

func TestTheFloorIsTheLargerOfFiveGigabytesAndFivePercent(t *testing.T) {
	if got := diskFloor(50 * 1024 * 1024 * 1024); got != diskFloorMinBytes {
		t.Fatalf("floor of 50 GiB = %d, want 5 GiB", got)
	}
	if got := diskFloor(testVolume); got != testVolume/20 {
		t.Fatalf("floor of 200 GiB = %d, want 10 GiB", got)
	}
}

// Every piece of media is kept (owner, 2026-10-26): one larger than any old bound is streamed whole, never held in memory.
func TestAPictureOfAnySizeIsSavedWhole(t *testing.T) {
	dir := t.TempDir()
	downloader := &streamingDownloader{chunk: make([]byte, 1024*1024), times: 40}
	store := newAudioMediaStore(dir, downloader)
	free := uint64(testVolume)
	store.floor.space = spaceOf(&free, testVolume)
	rec, _ := recordFromMessage(context.Background(), nil, store, captionEvent("big-1", &waE2E.Message{ImageMessage: &waE2E.ImageMessage{
		Mimetype:   proto.String("image/jpeg"),
		FileLength: proto.Uint64(10),
	}}))
	if rec.DownloadStatus != "ok" || rec.MediaSizeBytes != 40*1024*1024 {
		t.Fatalf("record = %#v", rec)
	}
	writer := newSpoolWriter(filepath.Join(dir, spoolDirName))
	writer.leaf = store.images.leaf
	if err := writer.writeBatch([]spoolRecord{rec}); err != nil {
		t.Fatal(err)
	}
	if info, err := os.Stat(filepath.Join(dir, rec.MediaPath)); err != nil || info.Size() != 40*1024*1024 {
		t.Fatalf("saved file: %v", err)
	}
}

func TestBelowTheFloorTheMessageIsKeptAndItsMediaWaits(t *testing.T) {
	dir := t.TempDir()
	downloader := &streamingDownloader{chunk: []byte("picture"), times: 1}
	store := newAudioMediaStore(dir, downloader)
	free := uint64(4 * 1024 * 1024 * 1024) // under the 10 GiB floor
	store.floor.space = spaceOf(&free, testVolume)
	rec, ok := recordFromMessage(context.Background(), nil, store, captionEvent("wait-1", &waE2E.Message{ImageMessage: &waE2E.ImageMessage{
		Mimetype:   proto.String("image/jpeg"),
		Caption:    proto.String("the harbour"),
		MediaKey:   []byte{1, 2, 3},
		DirectPath: proto.String("/mms/image/wait-1"),
	}}))
	if !ok || rec.DownloadStatus != mediaWaitingStatus || rec.MediaPath != "" || rec.Text != "the harbour" {
		t.Fatalf("record = %#v", rec)
	}
	if downloader.calls != 0 {
		t.Fatalf("a download was started below the floor")
	}
	// Waiting list lives in media-waiting.db beside session.db (outside spool/) and carries no message text.
	if got := waitingRowCount(t, dir); got != 1 {
		t.Fatalf("waiting rows = %d, want 1", got)
	}
	waitingRaw, err := os.ReadFile(filepath.Join(dir, waitingDBName))
	if err != nil {
		t.Fatalf("waiting db missing: %v", err)
	}
	if strings.Contains(string(waitingRaw), "the harbour") {
		t.Fatalf("waiting db leaked message text")
	}
	if files := stagedMediaInLeaf(t, dir, store.floor.leaf, "images"); len(files) != 0 {
		t.Fatalf("staged media left: %v", files)
	}
}

func TestADownloadThatTakesTheVolumeBelowTheFloorStopsAndWaits(t *testing.T) {
	saved := diskCheckEveryBytes
	diskCheckEveryBytes = 1024
	defer func() { diskCheckEveryBytes = saved }()
	dir := t.TempDir()
	free := uint64(testVolume)
	downloader := &streamingDownloader{chunk: make([]byte, 4096), times: 16}
	store := newAudioMediaStore(dir, downloader)
	store.floor.space = spaceOf(&free, testVolume)
	// The volume fills while the video downloads.
	downloader.during = func() { free = 1024 }
	rec, _ := recordFromMessage(context.Background(), nil, store, captionEvent("clip-9", &waE2E.Message{VideoMessage: &waE2E.VideoMessage{Mimetype: proto.String("video/mp4")}}))
	if rec.DownloadStatus != mediaWaitingStatus || rec.MediaPath != "" {
		t.Fatalf("record = %#v", rec)
	}
	if downloader.written > 4096 {
		t.Fatalf("written = %d after the floor was reached", downloader.written)
	}
	if files := stagedMediaInLeaf(t, dir, store.floor.leaf, "video"); len(files) != 0 {
		t.Fatalf("staged media left: %v", files)
	}
}

func TestAFailedDownloadLeavesNoTemp(t *testing.T) {
	dir := t.TempDir()
	downloader := &streamingDownloader{chunk: []byte("partial bytes"), times: 3, err: errors.New("network unavailable")}
	store := newAudioMediaStore(dir, downloader)
	free := uint64(testVolume)
	store.floor.space = spaceOf(&free, testVolume)
	rec, _ := recordFromMessage(context.Background(), nil, store, captionEvent("cut-1", &waE2E.Message{VideoMessage: &waE2E.VideoMessage{Mimetype: proto.String("video/mp4")}}))
	if !strings.HasPrefix(rec.DownloadStatus, "failed:") || rec.MediaPath != "" {
		t.Fatalf("record = %#v", rec)
	}
	if files := stagedMediaInLeaf(t, dir, store.floor.leaf, "video"); len(files) != 0 {
		t.Fatalf("staged media left: %v", files)
	}
}

// io.Copy prefers the destination's ReadFrom; the floor file's own one goes through Write, so the floor still holds.
func TestIoCopyIntoTheFloorFileStopsAtTheFloor(t *testing.T) {
	saved := diskCheckEveryBytes
	diskCheckEveryBytes = 1
	defer func() { diskCheckEveryBytes = saved }()
	tmp, err := os.CreateTemp(t.TempDir(), "floor-*")
	if err != nil {
		t.Fatal(err)
	}
	defer tmp.Close()
	free := uint64(1024)
	floor := &mediaFloor{space: spaceOf(&free, testVolume)}
	file := &floorFile{file: tmp, floor: floor, dir: filepath.Dir(tmp.Name())}
	hasher := sha256.New()
	n, err := io.Copy(file, io.TeeReader(bytes.NewReader(make([]byte, 1024*1024)), hasher))
	if !errors.Is(err, errWaitingForDisk) {
		t.Fatalf("copy err = %v", err)
	}
	info, _ := tmp.Stat()
	if n != 0 || info.Size() != 0 {
		t.Fatalf("copied %d, file %d below the floor", n, info.Size())
	}
	var _ whatsmeow.File = file
}

// The same stem Olympus computes (live-connector.ts, whatsAppMediaFileStem), so it finds a message's temps.
func TestMediaFileStemMatchesOlympus(t *testing.T) {
	if got := mediaFileStem(" 15550001111:3@S.WhatsApp.net ", "3EB0/ä x"); got != "3EB0___x-ebc4198b0daec666" {
		t.Fatalf("stem = %q", got)
	}
}

func TestWaitingMediaDownloadsWhenRoomReturnsAndEmitsFollowUpWithoutKeys(t *testing.T) {
	helper := t.TempDir()
	spool := filepath.Join(helper, spoolDirName)
	free := uint64(1024)
	downloader := &streamingDownloader{chunk: []byte("picture bytes"), times: 1}
	store := newAudioMediaStore(helper, downloader)
	store.floor.space = spaceOf(&free, testVolume)
	status := newCaptureStatus(spool)
	store.floor.status = status

	rec, ok := recordFromMessage(context.Background(), nil, store, captionEvent("wait-room-1", &waE2E.Message{ImageMessage: &waE2E.ImageMessage{
		Mimetype:      proto.String("image/jpeg"),
		Caption:       proto.String("planted caption secret"),
		MediaKey:      []byte{1, 2, 3},
		FileEncSHA256: []byte{4, 5, 6},
		FileSHA256:    []byte{7, 8, 9},
		DirectPath:    proto.String("/mms/image/wait-room-1"),
	}}))
	if !ok || rec.DownloadStatus != mediaWaitingStatus || !status.receipt().MediaWaitingForDisk {
		t.Fatalf("initial waiting record = %#v, status = %#v", rec, status.receipt())
	}

	writer := newSpoolWriter(spool)
	var emitted []spoolRecord
	store.floor.onRoom = func() {
		store.drainWaiting(context.Background(), func(r spoolRecord) error {
			writer.leaf = store.floor.leaf
			emitted = append(emitted, r)
			return writer.writeRecord(r)
		})
	}
	free = testVolume
	store.floor.look()

	if len(emitted) != 1 {
		t.Fatalf("emitted %d follow-up records, want 1", len(emitted))
	}
	followUp := emitted[0]
	if followUp.ID != "wait-room-1" || followUp.DownloadStatus != "ok" || !filepath.IsLocal(followUp.MediaPath) {
		t.Fatalf("follow-up record = %#v", followUp)
	}
	if !strings.HasPrefix(followUp.MediaPath, "spool/") {
		t.Fatalf("follow-up media path %q is outside hand-over", followUp.MediaPath)
	}
	gotBytes, err := os.ReadFile(filepath.Join(helper, followUp.MediaPath))
	if err != nil || string(gotBytes) != "picture bytes" {
		t.Fatalf("follow-up media bytes = %q (%v)", gotBytes, err)
	}
	encoded, err := json.Marshal(followUp)
	if err != nil {
		t.Fatal(err)
	}
	for _, forbidden := range []string{"media_key", "media_direct_path", "media_file_sha256", "media_file_enc_sha256", "media_key_timestamp", "secret_redacted", "planted caption secret"} {
		if strings.Contains(string(encoded), forbidden) {
			t.Fatalf("follow-up record leaked %q: %s", forbidden, encoded)
		}
	}
	if got := waitingRowCount(t, helper); got != 0 {
		t.Fatalf("waiting list was not cleared after drain: %d rows", got)
	}
	if status.receipt().MediaWaitingForDisk {
		t.Fatal("status still reports media waiting after drain")
	}
}

func TestWaitingMediaDrainsAtStartAcrossRestart(t *testing.T) {
	helper := t.TempDir()
	free := uint64(1024)
	firstStore := newAudioMediaStore(helper, &streamingDownloader{chunk: []byte("audio bytes"), times: 1})
	firstStore.floor.space = spaceOf(&free, testVolume)
	_, ok := recordFromMessage(context.Background(), nil, firstStore, captionEvent("wait-restart-1", &waE2E.Message{AudioMessage: &waE2E.AudioMessage{
		Mimetype:      proto.String("audio/ogg"),
		MediaKey:      []byte{1, 2, 3},
		FileEncSHA256: []byte{4, 5, 6},
		FileSHA256:    []byte{7, 8, 9},
		DirectPath:    proto.String("/mms/audio/wait-restart-1"),
	}}))
	if !ok {
		t.Fatal("expected waiting record")
	}

	// Simulate a bridge restart once disk space is back.
	free = testVolume
	restarted := newAudioMediaStore(helper, &streamingDownloader{chunk: []byte("audio bytes"), times: 1})
	restarted.floor.space = spaceOf(&free, testVolume)
	var emitted []spoolRecord
	restarted.drainWaiting(context.Background(), func(r spoolRecord) error {
		emitted = append(emitted, r)
		return errors.New("publish refused before ready")
	})
	if len(emitted) != 1 || emitted[0].ID != "wait-restart-1" || emitted[0].DownloadStatus != "ok" {
		t.Fatalf("restarted drain emitted = %#v", emitted)
	}
	if got := waitingRowCount(t, helper); got != 1 {
		t.Fatalf("waiting row was retired despite failed publish: %d rows", got)
	}
	writer := newSpoolWriter(filepath.Join(helper, spoolDirName))
	restarted.drainWaiting(context.Background(), func(r spoolRecord) error {
		writer.leaf = restarted.floor.leaf
		return writer.writeRecord(r)
	})
	if got := waitingRowCount(t, helper); got != 0 {
		t.Fatalf("waiting list survived startup drain: %d rows", got)
	}
}

func TestWaitingMediaKeepsTransientFailureAndDropsPermanentFailure(t *testing.T) {
	helper := t.TempDir()
	free := uint64(1024)
	downloader := &streamingDownloader{chunk: []byte("bytes"), times: 1}
	store := newAudioMediaStore(helper, downloader)
	store.floor.space = spaceOf(&free, testVolume)
	_, _ = recordFromMessage(context.Background(), nil, store, captionEvent("retry-1", &waE2E.Message{ImageMessage: &waE2E.ImageMessage{
		Mimetype:   proto.String("image/jpeg"),
		DirectPath: proto.String("/mms/image/retry-1"),
	}}))

	free = testVolume
	downloader.err = errors.New("connection reset by peer")
	store.drainWaiting(context.Background(), nil)
	if got := waitingRowCount(t, helper); got != 1 {
		t.Fatalf("transient error dropped waiting entry: %d rows", got)
	}

	downloader.err = fmt.Errorf("download: %w", whatsmeow.ErrInvalidMediaSHA256)
	store.drainWaiting(context.Background(), nil)
	if got := waitingRowCount(t, helper); got != 0 {
		t.Fatalf("permanent error kept waiting entry: %d rows", got)
	}
}
