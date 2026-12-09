package main

import (
	"bytes"
	"fmt"
	"os"
	"path/filepath"
	"testing"
)

func TestFourthAuditRecordFilesStayWithinTheSpoolQueueSize(t *testing.T) {
	spool := filepath.Join(t.TempDir(), "helper", "spool")
	if err := os.MkdirAll(filepath.Dir(spool), 0o700); err != nil {
		t.Fatal(err)
	}
	writer := newSpoolWriter(spool)
	const total = 3 * spoolQueueSize
	// Supply a large burst directly. The publisher must impose its own per-file bound.
	burst := make([]spoolRecord, total)
	for i := range total {
		burst[i] = handoverTextRecord(fmt.Sprintf("burst-%d", i), "made-up burst message")
	}
	if err := writer.writeBatch(burst); err != nil {
		t.Fatal(err)
	}

	count := 0
	for _, name := range handoverRecordNames(t, spool) {
		lines := bytes.Count(handoverFileBytes(t, filepath.Join(spool, name)), []byte{'\n'})
		if lines > spoolQueueSize {
			t.Errorf("%s contains %d records, the writer's bound is %d", name, lines, spoolQueueSize)
		}
		count += lines
	}
	if count != total {
		t.Errorf("published %d of %d supplied records", count, total)
	}
}
