//go:build darwin || linux

package main

import (
	"errors"
	"os"
	"path/filepath"
	"syscall"
)

const noFollowFlag = syscall.O_NOFOLLOW

// Take the same flock as the pairing/capture spawner. Keep the inode after
// release so a contender never locks a replacement file beside an existing lock.
func holdBridgeSessionLock(stateDir string) (func(), error) {
	if !canWriteRootFile(lockFileName) {
		return nil, errors.New("session_lock_failed")
	}
	fd, err := syscall.Open(filepath.Join(stateDir, lockFileName), syscall.O_CREAT|syscall.O_RDWR|syscall.O_CLOEXEC|syscall.O_NOFOLLOW, 0o600)
	if err != nil {
		return nil, errors.New("session_lock_failed")
	}
	file := os.NewFile(uintptr(fd), lockFileName)
	info, err := file.Stat()
	if err != nil || !info.Mode().IsRegular() {
		closeReadOnly(file)
		return nil, errors.New("session_lock_failed")
	}
	if err = syscall.Flock(fd, syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		closeReadOnly(file)
		if errors.Is(err, syscall.EWOULDBLOCK) || errors.Is(err, syscall.EAGAIN) {
			return nil, errors.New("session_busy")
		}
		return nil, errors.New("session_lock_failed")
	}
	return func() { closeReadOnly(file) }, nil
}
