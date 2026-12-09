package main

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

const (
	bridgeDirTagName    = ".olympus-bridge-owned"
	bridgeDirTagContent = "olympus-whatsapp-bridge-owned-v1\n"
	bridgeTempDirName   = ".olympus-tmp"
	bridgeTempPrefix    = ".olympus-tmp-"
	bridgeTempSuffix    = ".tmp"
)

var errDirNotBridgeOwned = errors.New("directory is not tagged as bridge-owned")

// bridgeRootStateFiles lists the exact fixed bridge state filenames allowed to
// be removed directly in stateDir. The bridge never walks stateDir to remove.
var bridgeRootStateFiles = map[string]struct{}{
	sessionDBName:              {},
	sessionDBName + "-wal":     {},
	sessionDBName + "-shm":     {},
	sessionDBName + "-journal": {},
	mediaWaitingFileName:       {},
	groupNamesFileName:         {},
	captureStatusName:          {},
	"pairing-status.json":      {},
	readinessName:              {},
	qrPNGFileName:              {},
	qrFileName:                 {},
	spoolSeqName:               {},
}

var bridgeRootStateFileOrder = []string{
	sessionDBName,
	sessionDBName + "-wal",
	sessionDBName + "-shm",
	sessionDBName + "-journal",
	mediaWaitingFileName,
	groupNamesFileName,
	captureStatusName,
	"pairing-status.json",
	readinessName,
	qrPNGFileName,
	qrFileName,
	spoolSeqName,
}

var bridgeRootKnownDirs = map[string]struct{}{
	spoolDirName:      {},
	historyPendingDir: {},
	bridgeTempDirName: {},
}

var retirableOwnedDirs = map[string]struct{}{
	historyPendingDir: {},
	bridgeTempDirName: {},
}

func checkHelperBaseName(name string) error {
	if name == "" || name == "." || name == ".." || filepath.Base(name) != name ||
		strings.ContainsAny(name, `/\`) {
		return fmt.Errorf("invalid helper file name %q", name)
	}
	return nil
}

func isHex16(s string) bool {
	if len(s) != 16 {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
			return false
		}
	}
	return true
}

func isBridgeAtomicTempName(name string) bool {
	if checkHelperBaseName(name) != nil || !strings.HasPrefix(name, bridgeTempPrefix) || !strings.HasSuffix(name, bridgeTempSuffix) {
		return false
	}
	inner := strings.TrimSuffix(strings.TrimPrefix(name, bridgeTempPrefix), bridgeTempSuffix)
	dash := strings.LastIndexByte(inner, '-')
	if dash <= 0 || !isHex16(inner[dash+1:]) {
		return false
	}
	return checkHelperBaseName(inner[:dash]) == nil
}

func isBatchTempName(name string) bool {
	return checkHelperBaseName(name) == nil &&
		strings.HasPrefix(name, ".batch-") &&
		strings.HasSuffix(name, ".tmp") &&
		len(name) > len(".batch-.tmp")
}

func isPublishedBatchName(name string) bool {
	if checkHelperBaseName(name) != nil || strings.HasPrefix(name, ".") || !strings.HasSuffix(name, ".jsonl") {
		return false
	}
	stem := strings.TrimSuffix(name, ".jsonl")
	if stem == "" {
		return false
	}
	_, err := strconv.ParseUint(stem, 10, 64)
	return err == nil
}

func isHistoryNotificationFileName(name string) bool {
	if checkHelperBaseName(name) != nil || strings.HasPrefix(name, ".") || !strings.HasSuffix(name, ".pb") {
		return false
	}
	stem := strings.TrimSuffix(name, ".pb")
	if stem == "" {
		return false
	}
	for _, r := range stem {
		if !((r >= 'A' && r <= 'Z') || (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '-' || r == '_') {
			return false
		}
	}
	return true
}

func historyTempTargetName(name string) (string, bool) {
	if !isBridgeAtomicTempName(name) {
		return "", false
	}
	inner := strings.TrimSuffix(strings.TrimPrefix(name, bridgeTempPrefix), bridgeTempSuffix)
	dash := strings.LastIndexByte(inner, '-')
	target := inner[:dash]
	if !isHistoryNotificationFileName(target) {
		return "", false
	}
	return target, true
}

func isHistoryTempFileName(name string) bool {
	_, ok := historyTempTargetName(name)
	return ok
}

// isBridgeMediaFileName matches filenames produced by mediaFileStem + linkTemp:
// `<readable>-<16hex>[-<attempt>].<ext>`.
func isBridgeMediaFileName(name string) bool {
	if checkHelperBaseName(name) != nil || strings.HasPrefix(name, ".") {
		return false
	}
	ext := filepath.Ext(name)
	if len(ext) < 2 {
		return false
	}
	for i := 1; i < len(ext); i++ {
		c := ext[i]
		if !((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9')) {
			return false
		}
	}
	stem := strings.TrimSuffix(name, ext)
	if dash := strings.LastIndexByte(stem, '-'); dash > 0 && dash < len(stem)-1 {
		tail := stem[dash+1:]
		if len(tail) <= 2 {
			allDigits := true
			for i := 0; i < len(tail); i++ {
				if tail[i] < '0' || tail[i] > '9' {
					allDigits = false
					break
				}
			}
			if allDigits {
				stem = stem[:dash]
			}
		}
	}
	dash := strings.LastIndexByte(stem, '-')
	if dash <= 0 || !isHex16(stem[dash+1:]) {
		return false
	}
	readable := stem[:dash]
	if len(readable) == 0 || len(readable) > audioMediaReadableStemMax {
		return false
	}
	for _, r := range readable {
		switch {
		case r >= 'a' && r <= 'z',
			r >= 'A' && r <= 'Z',
			r >= '0' && r <= '9',
			r == '-', r == '_', r == '.':
		default:
			return false
		}
	}
	return true
}

func isBridgeOwnedGeneratedName(relDir []string, name string) bool {
	switch len(relDir) {
	case 1:
		switch relDir[0] {
		case bridgeTempDirName:
			return isBridgeAtomicTempName(name) || isMediaTemp(name)
		case spoolDirName:
			return isBatchTempName(name)
		case historyPendingDir:
			return isHistoryNotificationFileName(name) || isHistoryTempFileName(name)
		}
	case 3:
		if relDir[0] == spoolDirName && relDir[1] == "media" &&
			(relDir[2] == "audio" || relDir[2] == "images" || relDir[2] == "video") {
			return isMediaTemp(name) || isBridgeMediaFileName(name)
		}
	}
	return false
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

func openNoFollowDir(parent *os.Root, name string) (*os.Root, error) {
	if err := checkHelperBaseName(name); err != nil {
		return nil, err
	}
	info, err := parent.Lstat(name)
	if err != nil {
		return nil, err
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
		return nil, fmt.Errorf("refusing non-directory %q", name)
	}
	return parent.OpenRoot(name)
}

func hasOwnedDirTag(dir *os.Root) bool {
	info, err := dir.Lstat(bridgeDirTagName)
	if err != nil || info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
		return false
	}
	raw, err := dir.ReadFile(bridgeDirTagName)
	return err == nil && string(raw) == bridgeDirTagContent
}

func writeOwnedDirTag(dir *os.Root) error {
	f, err := dir.OpenFile(bridgeDirTagName, os.O_WRONLY|os.O_CREATE|os.O_EXCL|noFollowFlag, 0o600)
	if err != nil {
		return err
	}
	if err := f.Chmod(0o600); err != nil {
		_ = f.Close()
		return err
	}
	if _, err := f.Write([]byte(bridgeDirTagContent)); err != nil {
		_ = f.Close()
		return err
	}
	if err := f.Sync(); err != nil {
		_ = f.Close()
		return err
	}
	return f.Close()
}

// openOwnedDirRoot opens a subdirectory inside stateDir without following any
// symlink at any path component, and verifies the leaf carries the bridge tag.
func openOwnedDirRoot(stateDir string, relParts ...string) (*os.Root, error) {
	if len(relParts) == 0 {
		return nil, errors.New("owned dir path cannot be empty")
	}
	cur, err := openHelperDirRoot(stateDir)
	if err != nil {
		return nil, err
	}
	for _, part := range relParts {
		next, err := openNoFollowDir(cur, part)
		_ = cur.Close()
		if err != nil {
			return nil, err
		}
		cur = next
	}
	if !hasOwnedDirTag(cur) {
		_ = cur.Close()
		return nil, errDirNotBridgeOwned
	}
	return cur, nil
}

// ensureOwnedDir ensures relParts exists inside stateDir without following any
// symlink. Every directory segment the bridge itself creates is tagged on
// creation; an already-existing untagged directory is never retroactively tagged.
func ensureOwnedDir(stateDir string, relParts ...string) (*os.Root, error) {
	if len(relParts) == 0 {
		return nil, errors.New("owned dir path cannot be empty")
	}
	cur, err := openHelperDirRoot(stateDir)
	if err != nil {
		return nil, err
	}
	for _, part := range relParts {
		if err := checkHelperBaseName(part); err != nil {
			_ = cur.Close()
			return nil, err
		}
		created := false
		info, err := cur.Lstat(part)
		if errors.Is(err, os.ErrNotExist) {
			if err := cur.Mkdir(part, 0o700); err != nil {
				if !errors.Is(err, os.ErrExist) {
					_ = cur.Close()
					return nil, err
				}
			} else {
				created = true
			}
			info, err = cur.Lstat(part)
		}
		if err != nil {
			_ = cur.Close()
			return nil, err
		}
		if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
			_ = cur.Close()
			return nil, fmt.Errorf("refusing non-directory %q", part)
		}
		next, err := cur.OpenRoot(part)
		_ = cur.Close()
		if err != nil {
			return nil, err
		}
		if created {
			if err := writeOwnedDirTag(next); err != nil {
				_ = next.Close()
				return nil, err
			}
		}
		cur = next
	}
	return cur, nil
}

func readRootDirNames(root *os.Root) ([]string, error) {
	f, err := root.Open(".")
	if err != nil {
		return nil, err
	}
	defer f.Close()
	return f.Readdirnames(-1)
}

func randomTempSuffix() (string, error) {
	var raw [8]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return "", err
	}
	return hex.EncodeToString(raw[:]), nil
}

// removeBridgeOwned is the bridge's single filesystem remover (Rule 7).
// Every deletion in non-test Go code passes through this one function:
//   - Never follows any symlink (stateDir, intermediate directories, or target).
//   - Never walks stateDir to remove; direct removals in stateDir are limited to
//     fixed bridge state filenames or retiring an empty tagged bridge directory.
//   - Inside any subdirectory, requires every parent to be a real directory, the
//     directory to carry the bridge's ownership tag, and the filename to match a
//     bridge-generated name pattern for that directory.
func removeBridgeOwned(stateDir string, relDir []string, name string) error {
	if err := checkHelperBaseName(name); err != nil {
		return err
	}
	var (
		root      *os.Root
		err       error
		expectDir bool
	)
	if len(relDir) == 0 {
		if _, ok := bridgeRootStateFiles[name]; ok {
			root, err = openHelperDirRoot(stateDir)
			if err != nil {
				if errors.Is(err, os.ErrNotExist) {
					return nil
				}
				return err
			}
		} else if _, ok := retirableOwnedDirs[name]; ok {
			owned, oerr := openOwnedDirRoot(stateDir, name)
			if oerr != nil {
				if errors.Is(oerr, os.ErrNotExist) {
					return nil
				}
				return oerr
			}
			entries, rerr := readRootDirNames(owned)
			_ = owned.Close()
			if rerr != nil {
				return rerr
			}
			for _, entry := range entries {
				if entry != bridgeDirTagName {
					return fmt.Errorf("refusing to remove non-empty owned dir %q", name)
				}
			}
			if err := removeBridgeOwned(stateDir, []string{name}, bridgeDirTagName); err != nil {
				return err
			}
			root, err = openHelperDirRoot(stateDir)
			if err != nil {
				return err
			}
			expectDir = true
		} else {
			return fmt.Errorf("refusing unrecognized helper root removal %q", name)
		}
	} else {
		if name != bridgeDirTagName && !isBridgeOwnedGeneratedName(relDir, name) {
			return fmt.Errorf("refusing unrecognized removal %q in %v", name, relDir)
		}
		root, err = openOwnedDirRoot(stateDir, relDir...)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				return nil
			}
			return err
		}
	}
	defer root.Close()
	info, err := root.Lstat(name)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return fmt.Errorf("refusing symlink removal %q", name)
	}
	if expectDir {
		if !info.IsDir() {
			return fmt.Errorf("refusing non-directory removal %q", name)
		}
	} else if !info.Mode().IsRegular() {
		return fmt.Errorf("refusing non-regular removal %q", name)
	}
	return root.Remove(name)
}

func checkRegularOrAbsent(root *os.Root, name string) error {
	if info, err := root.Lstat(name); err == nil {
		if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
			return fmt.Errorf("refusing non-regular target %q", name)
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return nil
}

// writeFileAtomicInDir writes payload to name strictly inside stateDir without
// following any symlink. Temporary files live inside stateDir/.olympus-tmp/ (a
// bridge-made, tagged directory), never in the supplied stateDir itself.
func writeFileAtomicInDir(stateDir string, name string, payload []byte, beforeRename func()) error {
	if err := checkHelperBaseName(name); err != nil {
		return err
	}
	stateRoot, err := openHelperDirRoot(stateDir)
	if err != nil {
		return err
	}
	defer stateRoot.Close()
	if err := checkRegularOrAbsent(stateRoot, name); err != nil {
		return err
	}
	tmpRoot, err := ensureOwnedDir(stateDir, bridgeTempDirName)
	if err != nil {
		return err
	}
	defer tmpRoot.Close()
	suffix, err := randomTempSuffix()
	if err != nil {
		return err
	}
	tmpName := fmt.Sprintf("%s%s-%s%s", bridgeTempPrefix, name, suffix, bridgeTempSuffix)
	file, err := tmpRoot.OpenFile(tmpName, os.O_RDWR|os.O_CREATE|os.O_EXCL|noFollowFlag, 0o600)
	if err != nil {
		return err
	}
	renamed := false
	defer func() {
		if !renamed {
			_ = removeBridgeOwned(stateDir, []string{bridgeTempDirName}, tmpName)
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
	if err := checkRegularOrAbsent(stateRoot, name); err != nil {
		return err
	}
	if err := stateRoot.Rename(bridgeTempDirName+"/"+tmpName, name); err != nil {
		return err
	}
	renamed = true
	_ = removeBridgeOwned(stateDir, nil, bridgeTempDirName)
	if dirFile, err := os.Open(stateDir); err == nil {
		_ = dirFile.Sync()
		_ = dirFile.Close()
	}
	return nil
}

// writeFileAtomicInOwnedDir writes payload to name inside a bridge-made, tagged
// subdirectory relDir of stateDir without following any symlink.
func writeFileAtomicInOwnedDir(stateDir string, relDir []string, name string, payload []byte, beforeRename func()) error {
	if err := checkHelperBaseName(name); err != nil {
		return err
	}
	dirRoot, err := ensureOwnedDir(stateDir, relDir...)
	if err != nil {
		return err
	}
	defer dirRoot.Close()
	if err := checkRegularOrAbsent(dirRoot, name); err != nil {
		return err
	}
	suffix, err := randomTempSuffix()
	if err != nil {
		return err
	}
	tmpName := fmt.Sprintf("%s%s-%s%s", bridgeTempPrefix, name, suffix, bridgeTempSuffix)
	file, err := dirRoot.OpenFile(tmpName, os.O_RDWR|os.O_CREATE|os.O_EXCL|noFollowFlag, 0o600)
	if err != nil {
		return err
	}
	renamed := false
	defer func() {
		if !renamed {
			_ = removeBridgeOwned(stateDir, relDir, tmpName)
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
	if err := checkRegularOrAbsent(dirRoot, name); err != nil {
		return err
	}
	if err := dirRoot.Rename(tmpName, name); err != nil {
		return err
	}
	renamed = true
	dirPath := filepath.Join(append([]string{stateDir}, relDir...)...)
	if dirFile, err := os.Open(dirPath); err == nil {
		_ = dirFile.Sync()
		_ = dirFile.Close()
	}
	return nil
}

// sweepHelperTemps removes stale bridge-generated temporary files from the
// bridge's tagged .olympus-tmp directory. Never walks stateDir to remove and
// never follows symlinks.
func sweepHelperTemps(stateDir string) {
	tmpRoot, err := openOwnedDirRoot(stateDir, bridgeTempDirName)
	if err != nil {
		return
	}
	names, err := readRootDirNames(tmpRoot)
	_ = tmpRoot.Close()
	if err != nil {
		return
	}
	for _, name := range names {
		if isBridgeAtomicTempName(name) || isMediaTemp(name) {
			_ = removeBridgeOwned(stateDir, []string{bridgeTempDirName}, name)
		}
	}
	_ = removeBridgeOwned(stateDir, nil, bridgeTempDirName)
}

// countUnrecognizedHelperFiles counts caller or unexpected entries in stateDir
// and the bridge's known subdirectories without following any symlink or
// modifying anything on disk.
func countUnrecognizedHelperFiles(stateDir string) int {
	stateRoot, err := openHelperDirRoot(stateDir)
	if err != nil {
		return 0
	}
	defer stateRoot.Close()
	names, err := readRootDirNames(stateRoot)
	if err != nil {
		return 0
	}
	count := 0
	for _, name := range names {
		info, err := stateRoot.Lstat(name)
		if err != nil {
			continue
		}
		if info.Mode()&os.ModeSymlink != 0 {
			count++
			continue
		}
		if info.IsDir() {
			if _, ok := bridgeRootKnownDirs[name]; !ok {
				count++
			}
			continue
		}
		if info.Mode().IsRegular() {
			if _, ok := bridgeRootStateFiles[name]; ok || name == "bridge.lock" {
				continue
			}
		}
		count++
	}
	count += countUnrecognizedInDir(stateRoot, []string{bridgeTempDirName}, func(owned bool, name string, info os.FileInfo) bool {
		return owned && info.Mode().IsRegular() && (name == bridgeDirTagName || isBridgeAtomicTempName(name))
	})
	count += countUnrecognizedInDir(stateRoot, []string{historyPendingDir}, func(owned bool, name string, info os.FileInfo) bool {
		return owned && info.Mode().IsRegular() && (name == bridgeDirTagName || isHistoryNotificationFileName(name) || isHistoryTempFileName(name))
	})
	if spoolRoot, err := openNoFollowDir(stateRoot, spoolDirName); err == nil {
		owned := hasOwnedDirTag(spoolRoot)
		if spoolNames, err := readRootDirNames(spoolRoot); err == nil {
			for _, name := range spoolNames {
				info, err := spoolRoot.Lstat(name)
				if err != nil {
					continue
				}
				if info.Mode()&os.ModeSymlink != 0 {
					count++
					continue
				}
				if info.IsDir() && name == "media" {
					count += countUnrecognizedInMedia(spoolRoot)
					continue
				}
				if info.Mode().IsRegular() && (isPublishedBatchName(name) || (owned && (name == bridgeDirTagName || isBatchTempName(name)))) {
					continue
				}
				count++
			}
		}
		_ = spoolRoot.Close()
	}
	return count
}

func countUnrecognizedInDir(parent *os.Root, rel []string, recognized func(owned bool, name string, info os.FileInfo) bool) int {
	cur := parent
	opened := []*os.Root{}
	defer func() {
		for i := len(opened) - 1; i >= 0; i-- {
			_ = opened[i].Close()
		}
	}()
	for _, part := range rel {
		next, err := openNoFollowDir(cur, part)
		if err != nil {
			return 0
		}
		opened = append(opened, next)
		cur = next
	}
	owned := hasOwnedDirTag(cur)
	names, err := readRootDirNames(cur)
	if err != nil {
		return 0
	}
	count := 0
	for _, name := range names {
		info, err := cur.Lstat(name)
		if err != nil {
			continue
		}
		if info.Mode()&os.ModeSymlink != 0 || !recognized(owned, name, info) {
			count++
		}
	}
	return count
}

func countUnrecognizedInMedia(spoolRoot *os.Root) int {
	mediaRoot, err := openNoFollowDir(spoolRoot, "media")
	if err != nil {
		return 0
	}
	defer mediaRoot.Close()
	owned := hasOwnedDirTag(mediaRoot)
	names, err := readRootDirNames(mediaRoot)
	if err != nil {
		return 0
	}
	count := 0
	for _, name := range names {
		info, err := mediaRoot.Lstat(name)
		if err != nil {
			continue
		}
		if info.Mode()&os.ModeSymlink != 0 {
			count++
			continue
		}
		if info.IsDir() && (name == "audio" || name == "images" || name == "video") {
			count += countUnrecognizedInDir(mediaRoot, []string{name}, func(kindOwned bool, entry string, entryInfo os.FileInfo) bool {
				return kindOwned && entryInfo.Mode().IsRegular() &&
					(entry == bridgeDirTagName || isMediaTemp(entry) || isBridgeMediaFileName(entry))
			})
			continue
		}
		if owned && info.Mode().IsRegular() && name == bridgeDirTagName {
			continue
		}
		count++
	}
	return count
}

// clearHelperState removes fixed helper-owned state files and bridge-owned
// scratch directories when unlinking an account, strictly through the single
// remover without walking stateDir or following symlinks.
func clearHelperState(stateDir string) {
	if stateDir == "" {
		return
	}
	for _, name := range bridgeRootStateFileOrder {
		_ = removeBridgeOwned(stateDir, nil, name)
	}
	sweepHelperTemps(stateDir)
	_ = removeBridgeOwned(stateDir, nil, bridgeTempDirName)
	if histRoot, err := openOwnedDirRoot(stateDir, historyPendingDir); err == nil {
		names, rerr := readRootDirNames(histRoot)
		_ = histRoot.Close()
		if rerr == nil {
			for _, name := range names {
				if isHistoryNotificationFileName(name) || isHistoryTempFileName(name) {
					_ = removeBridgeOwned(stateDir, []string{historyPendingDir}, name)
				}
			}
		}
		_ = removeBridgeOwned(stateDir, nil, historyPendingDir)
	}
}
