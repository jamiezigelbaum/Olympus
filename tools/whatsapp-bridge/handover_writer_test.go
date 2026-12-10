package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"testing/synctest"
	"time"
)

func newHandoverTestFolder(t *testing.T) string {
	t.Helper()
	helper := t.TempDir()
	root, err := ensureTaggedParent(helper, spoolDirName)
	if err != nil {
		t.Fatal(err)
	}
	_ = root.Close()
	return filepath.Join(helper, spoolDirName)
}

func handoverRecordNames(t *testing.T, spool string) []string {
	t.Helper()
	entries, err := os.ReadDir(spool)
	if err != nil {
		t.Fatal(err)
	}
	var names []string
	for _, entry := range entries {
		if !entry.IsDir() && !strings.HasPrefix(entry.Name(), ".") {
			names = append(names, entry.Name())
		}
	}
	return names // ReadDir sorts by filename in byte order.
}

func handoverFileBytes(t *testing.T, path string) []byte {
	t.Helper()
	body, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return body
}

func handoverRecords(t *testing.T, spool string) []map[string]json.RawMessage {
	t.Helper()
	var records []map[string]json.RawMessage
	for _, name := range handoverRecordNames(t, spool) {
		body := handoverFileBytes(t, filepath.Join(spool, name))
		for _, line := range bytes.Split(bytes.TrimSpace(body), []byte("\n")) {
			var record map[string]json.RawMessage
			if err := json.Unmarshal(line, &record); err != nil {
				t.Fatalf("invalid record in %s: %v", name, err)
			}
			records = append(records, record)
		}
	}
	return records
}

func handoverTextRecord(id, body string) spoolRecord {
	return spoolRecord{
		ID: id, Text: body, Timestamp: time.Now().UTC().Format(time.RFC3339),
		ChatJID: "15551234567@s.whatsapp.net", SenderJID: "15551234567@s.whatsapp.net",
	}
}

func handoverChild(t *testing.T, name, spool string, env ...string) error {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=^"+name+"$")
	cmd.Env = append(os.Environ(), append([]string{"L7_HANDOVER_SPOOL=" + spool}, env...)...)
	output, err := cmd.CombinedOutput()
	if len(output) != 0 {
		t.Logf("writer child: %s", output)
	}
	if ctx.Err() != nil {
		t.Fatalf("writer child did not finish: %v", ctx.Err())
	}
	var exit *exec.ExitError
	if err != nil && !errors.As(err, &exit) {
		t.Fatalf("launch writer child: %v", err)
	}
	return err
}

func TestHandoverClockFixture(t *testing.T) {
	spool := os.Getenv("L7_HANDOVER_SPOOL")
	if spool == "" {
		t.Skip("writer subprocess only")
	}
	synctest.Test(t, func(t *testing.T) {
		if os.Getenv("L7_HANDOVER_CLOCK") == "later" {
			time.Sleep(48 * time.Hour) // Advance only this child's virtual wall clock.
		}
		id := os.Getenv("L7_HANDOVER_RECORD")
		writer := newSpoolWriter(spool)
		if err := writer.writeBatch([]spoolRecord{handoverTextRecord(id, "synthetic "+id)}); err != nil {
			t.Fatal(err)
		}
	})
}

func TestHandoverNamesIncreaseAfterRestartWithClockSetBack(t *testing.T) {
	spool := newHandoverTestFolder(t)
	if err := handoverChild(t, "TestHandoverClockFixture", spool,
		"L7_HANDOVER_CLOCK=later", "L7_HANDOVER_RECORD=before-restart"); err != nil {
		t.Fatal(err)
	}
	first := handoverRecordNames(t, spool)
	if len(first) != 1 {
		t.Fatalf("first batch published %v, want one file", first)
	}
	if err := os.Remove(filepath.Join(spool, first[0])); err != nil {
		t.Fatal(err)
	}
	if err := handoverChild(t, "TestHandoverClockFixture", spool,
		"L7_HANDOVER_CLOCK=earlier", "L7_HANDOVER_RECORD=after-restart"); err != nil {
		t.Fatal(err)
	}
	second := handoverRecordNames(t, spool)
	if len(second) != 1 || second[0] <= first[0] {
		t.Fatalf("after emptying and rewinding the clock: %v must sort after %v", second, first)
	}
	if err := handoverChild(t, "TestHandoverClockFixture", spool,
		"L7_HANDOVER_CLOCK=earlier", "L7_HANDOVER_RECORD=same-clock"); err != nil {
		t.Fatal(err)
	}
	listed := handoverRecordNames(t, spool)
	if len(listed) != 2 || listed[0] != second[0] {
		t.Fatalf("another batch must have its own later filename: %v after %v", listed, second)
	}
	var ids []string
	for _, record := range handoverRecords(t, spool) {
		var id string
		if err := json.Unmarshal(record["id"], &id); err != nil {
			t.Fatal(err)
		}
		ids = append(ids, id)
	}
	if !slices.Equal(ids, []string{"after-restart", "same-clock"}) {
		t.Fatalf("listed batch order = %v", ids)
	}
}
