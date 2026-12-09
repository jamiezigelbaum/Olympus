package main

import (
	"bytes"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"testing"
)

func TestFourthAuditRecordFilesStayWithinTheSpoolQueueSize(t *testing.T) {
	spool := filepath.Join(t.TempDir(), "helper", "spool")
	if err := os.MkdirAll(filepath.Dir(spool), 0o700); err != nil {
		t.Fatal(err)
	}
	writer := newSpoolWriter(spool)
	const total = 3 * spoolQueueSize
	// Two independent producers each supply more than one file can hold.
	start := make(chan struct{})
	var producers sync.WaitGroup
	for producer := range 2 {
		producers.Go(func() {
			burst := make([]spoolRecord, total/2)
			for i := range burst {
				id := fmt.Sprintf("burst-%d-%d", producer, i)
				burst[i] = handoverTextRecord(id, "made-up burst message")
			}
			<-start
			if err := writer.writeBatch(burst); err != nil {
				t.Errorf("producer %d: %v", producer, err)
			}
		})
	}
	close(start)
	producers.Wait()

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
