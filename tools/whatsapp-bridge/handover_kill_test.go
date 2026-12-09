//go:build darwin || linux

package main

import (
	"bytes"
	"errors"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
)

func TestHandoverInterruptedWriteFixture(t *testing.T) {
	spool := os.Getenv("L7_HANDOVER_SPOOL")
	if spool == "" {
		t.Skip("writer subprocess only")
	}
	writer := newSpoolWriter(spool)
	// Let one batch publish, then force a short write on the next batch
	// without filling the volume or changing the parent's limits.
	if err := writer.writeBatch([]spoolRecord{handoverTextRecord("committed", "complete")}); err != nil {
		t.Fatal(err)
	}
	names := handoverRecordNames(t, spool)
	if len(names) != 1 {
		t.Fatalf("expected one published record file, found %v", names)
	}
	body := handoverFileBytes(t, filepath.Join(spool, names[0]))
	if err := os.WriteFile(filepath.Join(filepath.Dir(spool), "committed"), body, 0o600); err != nil {
		t.Fatal(err)
	}

	var limit syscall.Rlimit
	if err := syscall.Getrlimit(syscall.RLIMIT_FSIZE, &limit); err != nil {
		t.Fatal(err)
	}
	limit.Cur = 1024
	if err := syscall.Setrlimit(syscall.RLIMIT_FSIZE, &limit); err != nil {
		t.Fatal(err)
	}
	interrupted := make(chan os.Signal, 1)
	signal.Notify(interrupted, syscall.SIGXFSZ)
	defer signal.Stop(interrupted)
	go func() {
		<-interrupted
		_ = syscall.Kill(os.Getpid(), syscall.SIGKILL)
	}()
	err := writer.writeBatch([]spoolRecord{
		handoverTextRecord("interrupted", strings.Repeat("x", int(limit.Cur)*2)),
	})
	if !errors.Is(err, syscall.EFBIG) {
		t.Fatalf("expected file size limit to interrupt the write, got %v", err)
	}
	// Some systems report the failed write before delivering its signal.
	// Keep the child alive until the signal handler kills it.
	select {}
}

func TestHandoverKillDuringWriteLeavesPublishedBatchIntact(t *testing.T) {
	spool := newHandoverTestFolder(t)
	err := handoverChild(t, "TestHandoverInterruptedWriteFixture", spool)
	var exit *exec.ExitError
	if !errors.As(err, &exit) || exit.Sys().(syscall.WaitStatus).Signal() != syscall.SIGKILL {
		t.Fatalf("expected SIGKILL before the interrupted batch could publish, got %v", err)
	}
	expected := handoverFileBytes(t, filepath.Join(filepath.Dir(spool), "committed"))
	listed := handoverRecordNames(t, spool)
	if len(listed) != 1 {
		t.Fatalf("interrupted batch appeared in the listing: %v", listed)
	}
	if actual := handoverFileBytes(t, filepath.Join(spool, listed[0])); !bytes.Equal(actual, expected) {
		t.Fatalf("a partial write changed the published batch (before %d bytes, after %d)", len(expected), len(actual))
	}
}
