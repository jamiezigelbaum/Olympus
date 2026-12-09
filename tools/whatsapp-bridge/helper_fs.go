package main

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

func checkHelperBaseName(name string) error {
	if name == "" || name == "." || name == ".." || filepath.Base(name) != name ||
		strings.ContainsAny(name, `/\`) {
		return fmt.Errorf("invalid helper file name %q", name)
	}
	return nil
}

// openHelperDirRoot opens dir as an os.Root after checking that dir itself is a
// real directory (never a symlink). Operations on the returned root cannot
// escape dir.
func openHelperDirRoot(dir string) (*os.Root, error) {
	info, err := os.Lstat(dir)
	if err != nil {
		return nil, err
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
		return nil, fmt.Errorf("helper dir %q is not a directory", dir)
	}
	return os.OpenRoot(dir)
}

func randomTempSuffix() (string, error) {
	var raw [8]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return "", err
	}
	return hex.EncodeToString(raw[:]), nil
}

// writeFileAtomicInDir writes payload to name strictly inside dir without
// following any symlink on dir, on the temporary file, or on the target name.
// When beforeRename is non-nil it runs after fsync and close, before rename.
func writeFileAtomicInDir(dir string, name string, payload []byte, beforeRename func()) error {
	if err := checkHelperBaseName(name); err != nil {
		return err
	}
	root, err := openHelperDirRoot(dir)
	if err != nil {
		return err
	}
	defer root.Close()
	if info, err := root.Lstat(name); err == nil {
		if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
			return fmt.Errorf("refusing non-regular target %q", name)
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	suffix, err := randomTempSuffix()
	if err != nil {
		return err
	}
	tmpName := fmt.Sprintf(".%s.tmp-%s", name, suffix)
	file, err := root.OpenFile(tmpName, os.O_RDWR|os.O_CREATE|os.O_EXCL|noFollowFlag, 0o600)
	if err != nil {
		return err
	}
	renamed := false
	defer func() {
		if !renamed {
			_ = root.Remove(tmpName)
		}
	}()
	if err := file.Chmod(0o600); err != nil {
		_ = file.Close()
		return err
	}
	if _, err := file.Write(payload); err != nil {
		_ = file.Close()
		return err
	}
	if err := file.Sync(); err != nil {
		_ = file.Close()
		return err
	}
	if err := file.Close(); err != nil {
		return err
	}
	if beforeRename != nil {
		beforeRename()
	}
	if info, err := root.Lstat(name); err == nil {
		if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
			return fmt.Errorf("refusing non-regular target %q", name)
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if err := root.Rename(tmpName, name); err != nil {
		return err
	}
	renamed = true
	if dirFile, err := os.Open(dir); err == nil {
		_ = dirFile.Sync()
		_ = dirFile.Close()
	}
	return nil
}

// removeRegularInDir removes one regular file strictly inside dir without
// following any symlink.
func removeRegularInDir(dir string, name string) error {
	if err := checkHelperBaseName(name); err != nil {
		return err
	}
	root, err := openHelperDirRoot(dir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	defer root.Close()
	info, err := root.Lstat(name)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
		return fmt.Errorf("refusing non-regular file %q", name)
	}
	return root.Remove(name)
}

func isHelperRootTemp(name string) bool {
	if name == qrPNGFileName+".tmp" {
		return true
	}
	if strings.HasPrefix(name, ".pairing-status-") {
		return true
	}
	return strings.HasPrefix(name, ".") && strings.Contains(name, ".tmp")
}

// sweepHelperTemps removes stale bridge temporary files in stateDir and
// history-pending/ left by a killed run. Never follows symlinks.
func sweepHelperTemps(stateDir string) {
	if root, err := openHelperDirRoot(stateDir); err == nil {
		if entries, err := os.ReadDir(stateDir); err == nil {
			for _, entry := range entries {
				name := entry.Name()
				if !isHelperRootTemp(name) {
					continue
				}
				if info, err := root.Lstat(name); err == nil && info.Mode().IsRegular() {
					_ = root.Remove(name)
				}
			}
		}
		_ = root.Close()
	}
	histDir := filepath.Join(stateDir, historyPendingDir)
	if root, err := openHelperDirRoot(histDir); err == nil {
		if entries, err := os.ReadDir(histDir); err == nil {
			for _, entry := range entries {
				name := entry.Name()
				if !strings.HasPrefix(name, ".") || !strings.Contains(name, ".tmp") {
					continue
				}
				if info, err := root.Lstat(name); err == nil && info.Mode().IsRegular() {
					_ = root.Remove(name)
				}
			}
		}
		_ = root.Close()
	}
}

// clearHelperState removes helper-owned state files when unlinking an account,
// without using os.RemoveAll or following symlinks.
func clearHelperState(stateDir string) {
	if stateDir == "" {
		return
	}
	for _, name := range []string{
		sessionDBName,
		sessionDBName + "-wal",
		sessionDBName + "-shm",
		mediaWaitingFileName,
		groupNamesFileName,
		captureStatusName,
		"pairing-status.json",
		readinessName,
		qrPNGFileName,
		qrFileName,
		spoolSeqName,
	} {
		_ = removeRegularInDir(stateDir, name)
	}
	sweepHelperTemps(stateDir)
	histDir := filepath.Join(stateDir, historyPendingDir)
	if histRoot, err := openHelperDirRoot(histDir); err == nil {
		if entries, err := os.ReadDir(histDir); err == nil {
			for _, entry := range entries {
				name := entry.Name()
				if !strings.HasSuffix(name, ".pb") && !(strings.HasPrefix(name, ".") && strings.Contains(name, ".tmp")) {
					continue
				}
				if info, err := histRoot.Lstat(name); err == nil && info.Mode().IsRegular() {
					_ = histRoot.Remove(name)
				}
			}
		}
		_ = histRoot.Close()
		if stateRoot, err := openHelperDirRoot(stateDir); err == nil {
			_ = stateRoot.Remove(historyPendingDir)
			_ = stateRoot.Close()
		}
	}
}
