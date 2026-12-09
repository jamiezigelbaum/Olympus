package main

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"go.mau.fi/whatsmeow/proto/waE2E"
	"google.golang.org/protobuf/proto"
)

func handoverAudioMessage(size int) *waE2E.Message {
	return &waE2E.Message{AudioMessage: &waE2E.AudioMessage{
		Mimetype:          proto.String("audio/ogg"),
		FileLength:        proto.Uint64(uint64(size)),
		MediaKey:          []byte("made-up-key"),
		DirectPath:        proto.String("/made-up-media"),
		FileSHA256:        []byte("made-up-plaintext-hash"),
		FileEncSHA256:     []byte("made-up-ciphertext-hash"),
		MediaKeyTimestamp: proto.Int64(1),
	}}
}

func TestHandoverMediaIsCompleteBeforeItsRecordAndHelperRelative(t *testing.T) {
	spool := newHandoverTestFolder(t)
	helper := filepath.Dir(spool)
	voice := []byte("planted voice note bytes")
	store := newAudioMediaStore(helper, &fakeDownloader{bytes: voice})
	record, ok := recordFromMessage(context.Background(), nil, store,
		captionEvent("voice-with-file", handoverAudioMessage(len(voice))))
	if !ok || record.DownloadStatus != "ok" {
		t.Fatalf("fixture download did not succeed: %q", record.DownloadStatus)
	}
	if names := handoverRecordNames(t, spool); len(names) != 0 {
		t.Fatalf("record was already published: %v", names)
	}
	if !filepath.IsLocal(record.MediaPath) {
		t.Fatalf("record media path %q is not relative to the helper", record.MediaPath)
	}
	// Download stays inside the run leaf until writeBatch publishes it with its record.
	if _, err := os.Stat(filepath.Join(helper, record.MediaPath)); !os.IsNotExist(err) {
		t.Fatalf("media entered spool/ before batch publication: %v", err)
	}

	writer := newSpoolWriter(spool)
	writer.leaf = store.leaf
	if err := writer.writeBatch([]spoolRecord{record}); err != nil {
		t.Fatal(err)
	}
	media := filepath.Join(helper, record.MediaPath)
	rel, err := filepath.Rel(spool, media)
	if err != nil || !filepath.IsLocal(rel) || rel == "." {
		t.Fatalf("record media path %q is outside the hand-over", record.MediaPath)
	}
	if got := handoverFileBytes(t, media); !bytes.Equal(got, voice) {
		t.Fatal("media bytes were incomplete after batch publication")
	}
	records := handoverRecords(t, spool)
	if len(records) != 1 {
		t.Fatalf("published %d records, want one", len(records))
	}
	var publishedPath string
	if err := json.Unmarshal(records[0]["media_path"], &publishedPath); err != nil {
		t.Fatal(err)
	}
	if publishedPath != record.MediaPath {
		t.Fatalf("published record names %q, want %q", publishedPath, record.MediaPath)
	}
}

func TestHandoverRecordsNeverCarryMediaCredentialsOrRedactionFlags(t *testing.T) {
	spool := newHandoverTestFolder(t)
	helper := filepath.Dir(spool)
	voice := []byte("planted voice note bytes")
	store := newAudioMediaStore(helper, &fakeDownloader{bytes: voice})
	downloaded, ok := recordFromMessage(context.Background(), nil, store,
		captionEvent("downloaded", handoverAudioMessage(len(voice))))
	if !ok || downloaded.DownloadStatus != "ok" {
		t.Fatalf("fixture download did not succeed: %q", downloaded.DownloadStatus)
	}

	waitingStore := newAudioMediaStore(helper, &fakeDownloader{bytes: voice})
	waitingStore.floor.space = func(string) (uint64, uint64, error) { return 0, 100, nil }
	waiting, ok := recordFromMessage(context.Background(), nil, waitingStore,
		captionEvent("waiting", handoverAudioMessage(len(voice))))
	if !ok {
		t.Fatal("waiting fixture did not produce a record")
	}

	// Decode old input without referring to the Go field that is being deleted.
	var legacy spoolRecord
	if err := json.Unmarshal([]byte(`{"id":"legacy","secret_redacted":true}`), &legacy); err != nil {
		t.Fatal(err)
	}
	if err := newSpoolWriter(spool).writeBatch([]spoolRecord{downloaded, waiting, legacy}); err != nil {
		t.Fatal(err)
	}

	records := handoverRecords(t, spool)
	if len(records) != 3 {
		t.Fatalf("published %d records, want downloaded, waiting and legacy", len(records))
	}
	for _, record := range records {
		for _, field := range []string{
			"media_key", "media_direct_path", "media_file_sha256", "media_file_enc_sha256",
			"media_key_timestamp", "secret_redacted",
		} {
			if _, present := record[field]; present {
				t.Errorf("record %s contains forbidden field %s", record["id"], field)
			}
		}
	}
}

// A successful unlink receipt for the connector fixture, with no network or device.
func TestHandoverUnlinkFixture(t *testing.T) {
	helper := os.Getenv("L7_HANDOVER_UNLINK")
	if helper == "" {
		t.Skip("connector subprocess only")
	}
	if err := os.Remove(filepath.Join(helper, sessionDBName)); err != nil {
		t.Fatal(err)
	}
	os.Stdout.WriteString("{\"unlinked\":true}\n")
}
