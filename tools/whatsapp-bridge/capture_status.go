package main

import (
	"encoding/json"
	"log"
	"os"
	"path/filepath"
	"sync"
	"time"
)

const (
	captureStatusName     = "capture-status.json"
	captureStatusKind     = "whatsapp_capture_status"
	captureStatusInterval = time.Minute
)

type captureStatusReceipt struct {
	Kind                        string `json:"kind"`
	UpdatedAt                   string `json:"updated_at"`
	Connected                   bool   `json:"connected"`
	ConnectedThrough            string `json:"connected_through,omitempty"`
	MediaWaitingForDisk         bool   `json:"media_waiting_for_disk,omitempty"`
	UnrecognizedFiles           int    `json:"unrecognized_files,omitempty"`
	ReportedErrors              int64  `json:"reported_errors,omitempty"`
	ExpiredHistoryNotifications int64  `json:"expired_history_notifications,omitempty"`
}

type captureStatus struct {
	path, leaf string
	now        func() time.Time
	onWrite    func(string)
	wake       chan struct{}

	mu               sync.Mutex
	connected        bool
	connectedThrough time.Time
	mediaWaiting     bool
	unrecognized     int
	reportedErrors   int64
	expiredHistory   int64
	writeFailed      bool
}

func newCaptureStatus(spoolDir string) *captureStatus {
	s := &captureStatus{path: filepath.Join(helperDirOf(spoolDir), captureStatusName), now: time.Now, wake: make(chan struct{}, 1)}
	if raw, err := os.ReadFile(s.path); err == nil {
		var prev captureStatusReceipt
		if json.Unmarshal(raw, &prev) == nil && prev.Kind == captureStatusKind {
			if parsed, perr := time.Parse(time.RFC3339, prev.ConnectedThrough); perr == nil {
				s.connectedThrough = parsed
			}
		}
	}
	return s
}

func (s *captureStatus) poke() {
	select {
	case s.wake <- struct{}{}:
	default:
	}
}
func (s *captureStatus) update(fn func() bool) {
	if s == nil {
		return
	}
	s.mu.Lock()
	changed := fn()
	s.mu.Unlock()
	if changed {
		s.poke()
	}
}
func (s *captureStatus) setConnected(connected bool) {
	s.update(func() bool {
		if connected || s.connected {
			s.connectedThrough = s.now()
		}
		s.connected = connected
		return true
	})
}
func (s *captureStatus) setMediaWaiting(w bool) {
	s.update(func() bool { c := s.mediaWaiting != w; s.mediaWaiting = w; return c })
}
func (s *captureStatus) setUnrecognizedFiles(n int) {
	s.update(func() bool { c := s.unrecognized != n; s.unrecognized = n; return c })
}
func (s *captureStatus) recordError() { s.update(func() bool { s.reportedErrors++; return true }) }
func (s *captureStatus) recordExpiredHistory() {
	s.update(func() bool { s.expiredHistory++; return true })
}

func (s *captureStatus) receipt() captureStatusReceipt {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.now().UTC()
	if s.connected {
		s.connectedThrough = now
	}
	r := captureStatusReceipt{
		Kind: captureStatusKind, UpdatedAt: now.Format(time.RFC3339), Connected: s.connected,
		MediaWaitingForDisk: s.mediaWaiting, UnrecognizedFiles: s.unrecognized,
		ReportedErrors: s.reportedErrors, ExpiredHistoryNotifications: s.expiredHistory,
	}
	if !s.connectedThrough.IsZero() {
		r.ConnectedThrough = s.connectedThrough.UTC().Format(time.RFC3339)
	}
	return r
}

func (s *captureStatus) write() {
	payload, err := json.Marshal(s.receipt())
	if err == nil {
		err = writeFileAtomicInDir(filepath.Dir(s.path), s.leaf, filepath.Base(s.path), append(payload, '\n'), hookFor(s.onWrite, "capture_status"))
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if err != nil && !s.writeFailed {
		log.Printf("olympus-whatsapp-bridge: could not write the capture status receipt: %v", err)
	}
	s.writeFailed = err != nil
}

func (s *captureStatus) run(stop <-chan struct{}) {
	ticker := time.NewTicker(captureStatusInterval)
	defer ticker.Stop()
	s.write()
	for {
		select {
		case <-ticker.C:
			s.write()
		case <-s.wake:
			s.write()
		case <-stop:
			s.setConnected(false)
			s.write()
			return
		}
	}
}
