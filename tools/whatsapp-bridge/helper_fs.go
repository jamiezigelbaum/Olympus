package main

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
)

const (
	bridgeDirTagName    = ".olympus-bridge-owned"
	bridgeDirTagContent = "olympus-whatsapp-bridge-owned-v1\n"
	spoolTmpDirName     = ".tmp"
	lockFileName        = "bridge.lock"
	pairingStatusName   = "pairing-status.json"
	waitingDBName       = "media-waiting.db"
	dirScanPageSize     = 256
)

type dirOwnership int

const (
	dirUntagged dirOwnership = iota
	dirOwned
	dirUnfinishedMake
)

var (
	errDirNotBridgeOwned = errors.New("directory is not tagged as bridge-owned")
	errLeafHasReadyBatch = errors.New("leaf holds a ready batch")
	spoolTmpRel          = []string{spoolDirName, spoolTmpDirName}
	historyPendingRel    = []string{spoolDirName, historyPendingDirName}
	parentCreateMu       sync.Mutex
)

type removeKind int

const (
	removeFileInLeaf removeKind = iota
	removeDirInLeaf
	removeLeafTree
	removeUnfinishedLeaf
	removeInboxFile
	removeRootStateFile
)

type replaceKind int

const replaceRootStateFile replaceKind = iota

type rootFilePolicy struct{ write, remove bool }

// bridgeRootFiles is the closed table of root filenames the bridge may write,
// replace, or remove directly in stateDir. spool-seq and bridge.lock are never removed.
var bridgeRootFiles = map[string]rootFilePolicy{
	lockFileName:               {write: true, remove: false},
	sessionDBName:              {write: true, remove: true},
	sessionDBName + "-wal":     {write: true, remove: true},
	sessionDBName + "-shm":     {write: true, remove: true},
	sessionDBName + "-journal": {write: true, remove: true},
	waitingDBName:              {write: true, remove: true},
	waitingDBName + "-wal":     {write: true, remove: true},
	waitingDBName + "-shm":     {write: true, remove: true},
	waitingDBName + "-journal": {write: true, remove: true},
	captureStatusName:          {write: true, remove: true},
	pairingStatusName:          {write: true, remove: true},
	readinessName:              {write: true, remove: true},
	qrPNGFileName:              {write: true, remove: true},
	qrFileName:                 {write: false, remove: true},
	spoolSeqName:               {write: true, remove: false},
	groupNamesFileName:         {write: true, remove: true},
}

type readOnlyCloser struct{}

var readOnly readOnlyCloser

func (readOnlyCloser) release(c io.Closer) error {
	if c == nil {
		return nil
	}
	if err := c.Close(); err != nil {
		log.Printf("olympus-whatsapp-bridge: close read-only handle: %v", err)
		return err
	}
	return nil
}

// closeReadOnly closes a read-only handle. Only readOnlyCloser.release is
// excluded in config/errcheck-exclude.txt.
func closeReadOnly(c io.Closer) { readOnly.release(c) }

func safeErrDetail(err error) string {
	var errno syscall.Errno
	if errors.As(err, &errno) {
		return ": " + errno.Error()
	}
	return ""
}

func isRegular(info os.FileInfo) bool {
	return info.Mode()&os.ModeSymlink == 0 && info.Mode().IsRegular()
}
func isRealDir(info os.FileInfo) bool { return info.Mode()&os.ModeSymlink == 0 && info.IsDir() }
func ignoreNotExist(err error) error {
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	return err
}
func isKnownRootFile(name string) bool   { _, ok := bridgeRootFiles[name]; return ok }
func canWriteRootFile(name string) bool  { return bridgeRootFiles[name].write }
func canRemoveRootFile(name string) bool { return bridgeRootFiles[name].remove }
func isAllowedLeafParent(rel []string) bool {
	return len(rel) == 2 && rel[0] == spoolDirName && rel[1] == spoolTmpDirName
}
func isHistoryInboxParent(rel []string) bool {
	return len(rel) == 2 && rel[0] == spoolDirName && rel[1] == historyPendingDirName
}

func checkHelperBaseName(name string) error {
	if name == "" || name == "." || name == ".." || filepath.Base(name) != name || strings.ContainsAny(name, `/\`) {
		return fmt.Errorf("invalid helper file name %q", name)
	}
	return nil
}
func isHex32(s string) bool {
	if len(s) != 32 {
		return false
	}
	for i := 0; i < 32; i++ {
		if !((s[i] >= '0' && s[i] <= '9') || (s[i] >= 'a' && s[i] <= 'f')) {
			return false
		}
	}
	return true
}
func randomHex(nBytes int) (string, error) {
	raw := make([]byte, nBytes)
	if _, err := rand.Read(raw); err != nil {
		return "", err
	}
	return hex.EncodeToString(raw), nil
}
func syncDir(path string) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	if serr, cerr := f.Sync(), f.Close(); serr != nil {
		return serr
	} else {
		return cerr
	}
}
func openHelperDirRoot(dir string) (*os.Root, error) {
	info, err := os.Lstat(dir)
	if err != nil {
		return nil, err
	}
	if !isRealDir(info) {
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
	if !isRealDir(info) {
		return nil, fmt.Errorf("refusing non-directory %q", name)
	}
	return parent.OpenRoot(name)
}

func dirOwnershipState(dir *os.Root) (dirOwnership, error) {
	info, err := dir.Lstat(bridgeDirTagName)
	if errors.Is(err, os.ErrNotExist) {
		empty, eerr := dirContainsOnlyOptionalName(dir, "")
		if eerr == nil && empty {
			return dirUnfinishedMake, nil
		}
		return dirUntagged, eerr
	}
	if err != nil || !isRegular(info) {
		return dirUntagged, err
	}
	raw, err := dir.ReadFile(bridgeDirTagName)
	if err != nil {
		return dirUntagged, err
	}
	if string(raw) == bridgeDirTagContent {
		return dirOwned, nil
	}
	if len(raw) < len(bridgeDirTagContent) && strings.HasPrefix(bridgeDirTagContent, string(raw)) {
		if ok, oerr := dirContainsOnlyOptionalName(dir, bridgeDirTagName); oerr != nil || ok {
			if oerr != nil {
				return dirUntagged, oerr
			}
			return dirUnfinishedMake, nil
		}
	}
	return dirUntagged, nil
}

func dirContainsOnlyOptionalName(dir *os.Root, allowed string) (bool, error) {
	f, err := dir.Open(".")
	if err != nil {
		return false, err
	}
	defer closeReadOnly(f)
	names, err := f.Readdirnames(2)
	if err != nil && !errors.Is(err, io.EOF) {
		return false, err
	}
	return len(names) == 0 || (allowed != "" && len(names) == 1 && names[0] == allowed), nil
}
func writeTagFile(dir *os.Root, allowFinish bool) error {
	flags, truncate := os.O_RDWR|os.O_CREATE|os.O_EXCL|noFollowFlag, false
	if allowFinish {
		if info, err := dir.Lstat(bridgeDirTagName); err == nil {
			if !isRegular(info) {
				return fmt.Errorf("refusing non-regular tag %q", bridgeDirTagName)
			}
			flags, truncate = os.O_RDWR|noFollowFlag, true
		} else if !errors.Is(err, os.ErrNotExist) {
			return err
		}
	}
	return writePrivateFileFlags(dir, bridgeDirTagName, flags, truncate, []byte(bridgeDirTagContent))
}
func writePrivateFile(dir *os.Root, name string, payload []byte) error {
	return writePrivateFileFlags(dir, name, os.O_RDWR|os.O_CREATE|os.O_EXCL|noFollowFlag, false, payload)
}
func writePrivateFileFlags(dir *os.Root, name string, flags int, truncate bool, payload []byte) error {
	f, err := dir.OpenFile(name, flags, 0o600)
	if err != nil {
		return err
	}
	if err = f.Chmod(0o600); err == nil && truncate {
		err = f.Truncate(0)
	}
	if err == nil {
		_, err = f.Write(payload)
	}
	if err == nil {
		err = f.Sync()
	}
	if err != nil {
		return errors.Join(err, f.Close())
	}
	return f.Close()
}
func finishParentTag(next *os.Root, nextPath, curPath string, allowFinish bool) error {
	if err := writeTagFile(next, allowFinish); err != nil {
		return err
	}
	if err := syncDir(nextPath); err != nil {
		return err
	}
	if curPath != "" {
		return syncDir(curPath)
	}
	return nil
}

func ensureTaggedParent(stateDir string, relParts ...string) (*os.Root, error) {
	parentCreateMu.Lock()
	defer parentCreateMu.Unlock()
	return walkTaggedParent(stateDir, true, relParts...)
}
func openTaggedParent(stateDir string, relParts ...string) (*os.Root, error) {
	return walkTaggedParent(stateDir, false, relParts...)
}

func walkTaggedParent(stateDir string, create bool, relParts ...string) (*os.Root, error) {
	if len(relParts) == 0 {
		return nil, errors.New("parent path cannot be empty")
	}
	cur, err := openHelperDirRoot(stateDir)
	if err != nil {
		return nil, err
	}
	curPath := stateDir
	for i, part := range relParts {
		if err := checkHelperBaseName(part); err != nil {
			closeReadOnly(cur)
			return nil, err
		}
		rel, created := strings.Join(relParts[:i+1], "/"), false
		info, err := cur.Lstat(part)
		if create && errors.Is(err, os.ErrNotExist) {
			if mkErr := cur.Mkdir(part, 0o700); mkErr != nil && !errors.Is(mkErr, os.ErrExist) {
				closeReadOnly(cur)
				return nil, mkErr
			} else if mkErr == nil {
				created = true
			}
			info, err = cur.Lstat(part)
		}
		if err != nil || !isRealDir(info) {
			closeReadOnly(cur)
			if err != nil {
				return nil, err
			}
			return nil, fmt.Errorf("required parent %q is not a directory", rel)
		}
		next, err := cur.OpenRoot(part)
		closeReadOnly(cur)
		if err != nil {
			return nil, err
		}
		nextPath := filepath.Join(curPath, part)
		if created {
			err = finishParentTag(next, nextPath, curPath, false)
		} else {
			var state dirOwnership
			state, err = dirOwnershipState(next)
			if err == nil && state == dirUnfinishedMake && create {
				err = finishParentTag(next, nextPath, "", true)
			} else if err == nil && state != dirOwned {
				err = fmt.Errorf("untagged parent directory %q: %w", rel, errDirNotBridgeOwned)
			}
		}
		if err != nil {
			closeReadOnly(next)
			return nil, err
		}
		cur, curPath = next, nextPath
	}
	return cur, nil
}

func createTaggedLeaf(stateDir string, parentRel []string) (string, error) {
	if !isAllowedLeafParent(parentRel) {
		return "", fmt.Errorf("disallowed leaf parent %v", parentRel)
	}
	parent, err := ensureTaggedParent(stateDir, parentRel...)
	if err != nil {
		return "", err
	}
	defer closeReadOnly(parent)
	leaf, err := randomHex(16)
	if err != nil {
		return "", err
	}
	if err := parent.Mkdir(leaf, 0o700); err != nil {
		return "", err
	}
	leafRoot, err := openNoFollowDir(parent, leaf)
	if err != nil {
		return "", err
	}
	parentPath := filepath.Join(append([]string{stateDir}, parentRel...)...)
	err = finishParentTag(leafRoot, filepath.Join(parentPath, leaf), parentPath, false)
	closeReadOnly(leafRoot)
	return leaf, err
}

func openTaggedLeaf(stateDir string, parentRel []string, leaf string) (*os.Root, error) {
	if !isAllowedLeafParent(parentRel) || !isHex32(leaf) {
		return nil, errDirNotBridgeOwned
	}
	parent, err := openTaggedParent(stateDir, parentRel...)
	if err != nil {
		return nil, err
	}
	defer closeReadOnly(parent)
	leafRoot, err := openNoFollowDir(parent, leaf)
	if err != nil {
		return nil, err
	}
	if state, err := dirOwnershipState(leafRoot); err != nil || state != dirOwned {
		closeReadOnly(leafRoot)
		if err != nil {
			return nil, err
		}
		return nil, errDirNotBridgeOwned
	}
	return leafRoot, nil
}

func ensureSubdirInLeaf(leafRoot *os.Root, parts ...string) (*os.Root, error) {
	cur, closeCur := leafRoot, false
	cleanup := func() {
		if closeCur {
			closeReadOnly(cur)
		}
	}
	for _, part := range parts {
		if err := checkHelperBaseName(part); err != nil {
			cleanup()
			return nil, err
		}
		if _, err := cur.Lstat(part); errors.Is(err, os.ErrNotExist) {
			if mkErr := cur.Mkdir(part, 0o700); mkErr != nil && !errors.Is(mkErr, os.ErrExist) {
				cleanup()
				return nil, mkErr
			}
		} else if err != nil {
			cleanup()
			return nil, err
		}
		next, err := openNoFollowDir(cur, part)
		cleanup()
		if err != nil {
			return nil, err
		}
		cur, closeCur = next, true
	}
	return cur, nil
}

func forEachRootDirName(root *os.Root, visit func(name string) error) error {
	f, err := root.Open(".")
	if err != nil {
		return err
	}
	defer closeReadOnly(f)
	for {
		names, err := f.Readdirnames(dirScanPageSize)
		for _, name := range names {
			if verr := visit(name); verr != nil {
				return verr
			}
		}
		if errors.Is(err, io.EOF) {
			return nil
		}
		if err != nil {
			return err
		}
	}
}

func forEachRootEntry(root *os.Root, visit func(name string, info os.FileInfo) error) error {
	return forEachRootDirName(root, func(name string) error {
		info, err := root.Lstat(name)
		if err != nil {
			return ignoreNotExist(err)
		}
		return visit(name, info)
	})
}
func leafDirState(parent *os.Root, name string) (dirOwnership, error) {
	if !isHex32(name) {
		return dirUntagged, nil
	}
	info, err := parent.Lstat(name)
	if err != nil || !isRealDir(info) {
		return dirUntagged, ignoreNotExist(err)
	}
	sub, err := parent.OpenRoot(name)
	if err != nil {
		return dirUntagged, ignoreNotExist(err)
	}
	state, serr := dirOwnershipState(sub)
	closeReadOnly(sub)
	return state, serr
}

func forEachTaggedLeafAt(stateDir string, parentRel []string, onWrite func(string), visit func(leaf string) error) error {
	for {
		parent, err := openTaggedParent(stateDir, parentRel...)
		if err != nil {
			return ignoreNotExist(err)
		}
		var ownedPage, unfinishedPage []string
		err = forEachRootDirName(parent, func(name string) error {
			if name == bridgeDirTagName || !isHex32(name) || (len(ownedPage) >= dirScanPageSize && len(unfinishedPage) >= dirScanPageSize) {
				return nil
			}
			state, serr := leafDirState(parent, name)
			if serr != nil {
				return serr
			}
			if state == dirOwned && len(ownedPage) < dirScanPageSize {
				ownedPage = append(ownedPage, name)
			} else if state == dirUnfinishedMake && len(unfinishedPage) < dirScanPageSize {
				unfinishedPage = append(unfinishedPage, name)
			}
			return nil
		})
		closeReadOnly(parent)
		if err != nil || (len(unfinishedPage) == 0 && len(ownedPage) == 0) {
			return err
		}
		sort.Strings(unfinishedPage)
		for _, leaf := range unfinishedPage {
			if err := removeBridgeOwnedAt(stateDir, removeUnfinishedLeaf, parentRel, leaf, nil, onWrite); err != nil {
				return err
			}
		}
		sort.Strings(ownedPage)
		for _, leaf := range ownedPage {
			if err := visit(leaf); err != nil {
				return err
			}
			checkParent, perr := openTaggedParent(stateDir, parentRel...)
			if perr != nil {
				return ignoreNotExist(perr)
			}
			state, serr := leafDirState(checkParent, leaf)
			closeReadOnly(checkParent)
			if serr != nil {
				return serr
			}
			if state == dirOwned || state == dirUnfinishedMake {
				return fmt.Errorf("could not settle leaf %s", leaf)
			}
		}
	}
}

func removeBridgeOwned(stateDir string, kind removeKind, parentRel []string, leaf string, fileRel []string) error {
	return removeBridgeOwnedAt(stateDir, kind, parentRel, leaf, fileRel, nil)
}

// removeBridgeOwnedAt is the bridge's single caller of unlink and rmdir.
// Ownership is a place, never the shape of a filename. Six closed cases only:
// removeFileInLeaf, removeDirInLeaf, removeLeafTree, removeUnfinishedLeaf,
// removeInboxFile, and removeRootStateFile.
func removeBridgeOwnedAt(stateDir string, kind removeKind, parentRel []string, leaf string, fileRel []string, onWrite func(string)) error {
	unlinkOrRmdir := func(r *os.Root, name string) error {
		return ignoreNotExist(r.Remove(name))
	}
	removeRegular := func(r *os.Root, name string) error {
		if err := checkHelperBaseName(name); err != nil {
			return err
		}
		info, err := r.Lstat(name)
		if err != nil {
			return ignoreNotExist(err)
		}
		if !isRegular(info) {
			return fmt.Errorf("refusing non-regular removal %q", name)
		}
		return unlinkOrRmdir(r, name)
	}
	var removeTree func(dir *os.Root, deferTag bool) error
	removeTree = func(dir *os.Root, deferTag bool) error {
		for {
			removedAny := false
			err := forEachRootEntry(dir, func(name string, info os.FileInfo) error {
				if deferTag && name == bridgeDirTagName {
					return nil
				}
				if isRealDir(info) {
					sub, err := dir.OpenRoot(name)
					if err != nil {
						return err
					}
					serr := removeTree(sub, false)
					closeReadOnly(sub)
					if serr != nil {
						return serr
					}
				}
				if err := unlinkOrRmdir(dir, name); err != nil {
					return err
				}
				removedAny = true
				return nil
			})
			if err != nil || !removedAny {
				return err
			}
		}
	}

	switch kind {
	case removeFileInLeaf, removeDirInLeaf:
		if len(fileRel) == 0 {
			return errors.New("leaf path cannot be empty")
		}
		cur, err := openTaggedLeaf(stateDir, parentRel, leaf)
		if err != nil {
			return ignoreNotExist(err)
		}
		cur, err = walkNoFollowDirs(cur, fileRel[:len(fileRel)-1]...)
		if err != nil {
			return ignoreNotExist(err)
		}
		defer closeReadOnly(cur)
		target := fileRel[len(fileRel)-1]
		if kind == removeFileInLeaf {
			return removeRegular(cur, target)
		}
		sub, err := openNoFollowDir(cur, target)
		if err != nil {
			return ignoreNotExist(err)
		}
		err = removeTree(sub, false)
		closeReadOnly(sub)
		if err != nil {
			return err
		}
		return unlinkOrRmdir(cur, target)

	case removeLeafTree, removeUnfinishedLeaf:
		if !isAllowedLeafParent(parentRel) || !isHex32(leaf) {
			return errDirNotBridgeOwned
		}
		parentRoot, err := openTaggedParent(stateDir, parentRel...)
		if err != nil {
			return ignoreNotExist(err)
		}
		defer closeReadOnly(parentRoot)
		leafRoot, err := openNoFollowDir(parentRoot, leaf)
		if err != nil {
			return ignoreNotExist(err)
		}
		want := dirOwned
		if kind == removeUnfinishedLeaf {
			want = dirUnfinishedMake
		}
		if state, serr := dirOwnershipState(leafRoot); serr != nil {
			err = serr
		} else if state != want {
			err = errDirNotBridgeOwned
		} else if kind == removeUnfinishedLeaf {
			err = removeRegular(leafRoot, bridgeDirTagName)
		} else {
			if r, rerr := openNoFollowDir(leafRoot, "ready"); rerr == nil {
				empty, eerr := dirContainsOnlyOptionalName(r, "")
				closeReadOnly(r)
				if err = eerr; err == nil && !empty {
					err = errLeafHasReadyBatch
				}
			} else {
				err = ignoreNotExist(rerr)
			}
			if err == nil {
				if err = removeTree(leafRoot, true); err == nil {
					if onWrite != nil {
						onWrite("leaf_during_removal")
					}
					err = unlinkOrRmdir(leafRoot, bridgeDirTagName)
				}
			}
		}
		closeReadOnly(leafRoot)
		if err != nil {
			return err
		}
		return unlinkOrRmdir(parentRoot, leaf)

	case removeInboxFile, removeRootStateFile:
		var root *os.Root
		var err error
		if kind == removeInboxFile {
			if !isHistoryInboxParent(parentRel) || len(fileRel) != 1 || strings.HasPrefix(fileRel[0], ".") {
				return fmt.Errorf("refusing non-inbox removal %v", fileRel)
			}
			root, err = openTaggedParent(stateDir, historyPendingRel...)
		} else {
			if len(fileRel) != 1 || !canRemoveRootFile(fileRel[0]) {
				return fmt.Errorf("refusing unrecognized helper root removal %v", fileRel)
			}
			root, err = openHelperDirRoot(stateDir)
		}
		if err != nil {
			return ignoreNotExist(err)
		}
		defer closeReadOnly(root)
		return removeRegular(root, fileRel[0])
	}
	return errors.New("unknown removal kind")
}

func walkNoFollowDirs(cur *os.Root, parts ...string) (*os.Root, error) {
	for _, part := range parts {
		next, err := openNoFollowDir(cur, part)
		closeReadOnly(cur)
		if err != nil {
			return nil, err
		}
		cur = next
	}
	return cur, nil
}
func checkRegularOrAbsent(root *os.Root, name string) error {
	if info, err := root.Lstat(name); err == nil {
		if !isRegular(info) {
			return fmt.Errorf("refusing non-regular target %q", name)
		}
	} else {
		return ignoreNotExist(err)
	}
	return nil
}
func openWritableRootTarget(stateDir, name string) (*os.Root, error) {
	if err := checkHelperBaseName(name); err != nil {
		return nil, err
	}
	if !canWriteRootFile(name) {
		return nil, fmt.Errorf("refusing unrecognized helper root write %q", name)
	}
	stateRoot, err := openHelperDirRoot(stateDir)
	if err != nil {
		return nil, err
	}
	if err := checkRegularOrAbsent(stateRoot, name); err != nil {
		closeReadOnly(stateRoot)
		return nil, err
	}
	return stateRoot, nil
}

// replaceBridgeOwned is the bridge's single caller of Rename onto a destination
// that may already exist: dstRel must be a writable root filename in bridgeRootFiles.
func replaceBridgeOwned(stateDir string, kind replaceKind, srcRel, dstRel string) error {
	if kind != replaceRootStateFile {
		return errors.New("unknown replace kind")
	}
	stateRoot, err := openWritableRootTarget(stateDir, dstRel)
	if err != nil {
		return err
	}
	defer closeReadOnly(stateRoot)
	return stateRoot.Rename(srcRel, dstRel)
}
func renameToNewInRoot(root *os.Root, src, dst string) error {
	if _, err := root.Lstat(dst); err == nil {
		return fmt.Errorf("refusing to overwrite existing %q: %w", dst, os.ErrExist)
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return root.Rename(src, dst)
}
func removeEmptyLeaf(stateDir, leaf string, onWrite func(string)) error {
	if err := removeBridgeOwnedAt(stateDir, removeLeafTree, spoolTmpRel, leaf, nil, onWrite); !errors.Is(err, errLeafHasReadyBatch) {
		return err
	}
	return nil
}
func openOrCreateRunLeaf(stateDir, leaf string) (string, *os.Root, func() error, error) {
	created := leaf == ""
	if created {
		var err error
		if leaf, err = createTaggedLeaf(stateDir, spoolTmpRel); err != nil {
			return "", nil, nil, err
		}
	}
	leafRoot, err := openTaggedLeaf(stateDir, spoolTmpRel, leaf)
	if err != nil {
		if created {
			return "", nil, nil, errors.Join(err, removeBridgeOwned(stateDir, removeLeafTree, spoolTmpRel, leaf, nil))
		}
		return "", nil, nil, err
	}
	return leaf, leafRoot, func() error {
		closeReadOnly(leafRoot)
		if created {
			return removeEmptyLeaf(stateDir, leaf, nil)
		}
		return nil
	}, nil
}

func writeFileAtomicInDir(stateDir, leaf, name string, payload []byte, beforeRename func()) (retErr error) {
	stateRoot, err := openWritableRootTarget(stateDir, name)
	if err != nil {
		return err
	}
	closeReadOnly(stateRoot)
	useLeaf, leafRoot, releaseLeaf, err := openOrCreateRunLeaf(stateDir, leaf)
	if err != nil {
		return err
	}
	defer func() {
		if cerr := releaseLeaf(); cerr != nil && retErr == nil {
			retErr = cerr
		}
	}()
	atomicDir, err := ensureSubdirInLeaf(leafRoot, "atomic")
	if err != nil {
		return err
	}
	defer closeReadOnly(atomicDir)
	suffix, err := randomHex(8)
	if err != nil {
		return err
	}
	tmpName, renamed := suffix+".tmp", false
	defer func() {
		if !renamed {
			if cerr := removeBridgeOwned(stateDir, removeFileInLeaf, spoolTmpRel, useLeaf, []string{"atomic", tmpName}); cerr != nil {
				log.Printf("olympus-whatsapp-bridge: cleanup atomic temp %s: %v", tmpName, cerr)
			}
		}
	}()
	if err := writePrivateFile(atomicDir, tmpName, payload); err != nil {
		return err
	}
	if beforeRename != nil {
		beforeRename()
	}
	srcRel := spoolDirName + "/" + spoolTmpDirName + "/" + useLeaf + "/atomic/" + tmpName
	if err := replaceBridgeOwned(stateDir, replaceRootStateFile, srcRel, name); err != nil {
		return err
	}
	renamed = true
	return syncDir(stateDir)
}

func isIssuedBatchFile(root *os.Root, name string, maxSeq uint64) bool {
	if maxSeq == 0 || len(name) != 26 || !strings.HasSuffix(name, ".jsonl") {
		return false
	}
	if n, err := strconv.ParseUint(name[:20], 10, 64); err != nil || n < 1 || n > maxSeq {
		return false
	}
	f, err := root.Open(name)
	if err != nil {
		return false
	}
	var head [1]byte
	nr, rerr := f.Read(head[:])
	closeReadOnly(f)
	return (rerr == nil || errors.Is(rerr, io.EOF)) && nr == 1 && head[0] == '{'
}
func countUnrecognizedDir(parent *os.Root, okEntry func(owned bool, name string, info os.FileInfo) (bool, error)) (int, error) {
	state, err := dirOwnershipState(parent)
	if err != nil {
		return 0, err
	}
	owned, count := state == dirOwned, 0
	err = forEachRootEntry(parent, func(name string, info os.FileInfo) error {
		ok, e := okEntry(owned, name, info)
		if e != nil {
			return e
		}
		if !ok {
			count++
		}
		return nil
	})
	return count, err
}
func countUnrecognizedSubdir(parent *os.Root, name string, okEntry func(sub *os.Root, owned bool, en string, ei os.FileInfo) (bool, error)) (int, error) {
	sub, err := openNoFollowDir(parent, name)
	if err != nil {
		return 0, ignoreNotExist(err)
	}
	defer closeReadOnly(sub)
	return countUnrecognizedDir(sub, func(own bool, en string, ei os.FileInfo) (bool, error) { return okEntry(sub, own, en, ei) })
}

func countUnrecognizedHelperFiles(stateDir string) (int, error) {
	stateRoot, err := openHelperDirRoot(stateDir)
	if err != nil {
		return 0, err
	}
	defer closeReadOnly(stateRoot)
	var count int
	var firstErr error
	rec := func(e error) {
		if e != nil && firstErr == nil {
			firstErr = e
		}
	}
	rec(forEachRootEntry(stateRoot, func(name string, info os.FileInfo) error {
		if !((isRealDir(info) && (name == spoolDirName || name == "v1-originals")) || (isRegular(info) && isKnownRootFile(name))) {
			count++
		}
		return nil
	}))
	spoolRoot, serr := openNoFollowDir(stateRoot, spoolDirName)
	if serr != nil {
		rec(ignoreNotExist(serr))
		return count, firstErr
	}
	defer closeReadOnly(spoolRoot)
	sstate, oerr := dirOwnershipState(spoolRoot)
	rec(oerr)
	owned := oerr == nil && sstate == dirOwned
	var maxSeq uint64
	if rawSeq, qerr := stateRoot.ReadFile(spoolSeqName); qerr == nil {
		if n, perr := strconv.ParseUint(strings.TrimSpace(string(rawSeq)), 10, 64); perr == nil {
			maxSeq = n
		} else {
			rec(perr)
		}
	} else {
		rec(ignoreNotExist(qerr))
	}
	rec(forEachRootEntry(spoolRoot, func(name string, info os.FileInfo) error {
		if isRealDir(info) && (name == spoolTmpDirName || name == historyPendingDirName) {
			n, ce := countUnrecognizedSubdir(spoolRoot, name, func(sub *os.Root, own bool, en string, ei os.FileInfo) (bool, error) {
				if !own {
					return false, nil
				}
				if isRegular(ei) && en == bridgeDirTagName {
					return true, nil
				}
				if name == spoolTmpDirName && isRealDir(ei) {
					st, se := leafDirState(sub, en)
					return st == dirOwned, se
				}
				return name == historyPendingDirName && isRegular(ei) && !strings.HasPrefix(en, ".") && strings.HasSuffix(en, ".pb"), nil
			})
			count += n
			rec(ce)
			return nil
		}
		if isRealDir(info) && name == "media" {
			n, ce := countUnrecognizedSubdir(spoolRoot, "media", func(mediaRoot *os.Root, mOwn bool, mn string, mi os.FileInfo) (bool, error) {
				if isRealDir(mi) && (mn == "audio" || mn == "images" || mn == "video") {
					kn, ke := countUnrecognizedSubdir(mediaRoot, mn, func(_ *os.Root, kOwn bool, en string, ei os.FileInfo) (bool, error) {
						return kOwn && isRegular(ei) && (!strings.HasPrefix(en, ".") || en == bridgeDirTagName), nil
					})
					count += kn
					rec(ke)
					return true, nil
				}
				return mOwn && isRegular(mi) && mn == bridgeDirTagName, nil
			})
			count += n
			rec(ce)
			return nil
		}
		if !(isRegular(info) && ((owned && name == bridgeDirTagName) || isIssuedBatchFile(spoolRoot, name, maxSeq))) {
			count++
		}
		return nil
	}))
	return count, firstErr
}

// clearKeptHistory empties every framed notification file from the tagged
// history inbox spool/.history-pending/ in bounded pages while holding bridge.lock.
func clearKeptHistory(stateDir string) error {
	for {
		inboxRoot, err := openTaggedParent(stateDir, historyPendingRel...)
		if err != nil {
			return ignoreNotExist(err)
		}
		var page []string
		err = forEachRootEntry(inboxRoot, func(name string, info os.FileInfo) error {
			if !strings.HasPrefix(name, ".") && len(page) < dirScanPageSize && isRegular(info) {
				page = append(page, name)
			}
			return nil
		})
		closeReadOnly(inboxRoot)
		if err != nil || len(page) == 0 {
			return err
		}
		for _, name := range page {
			if err := removeBridgeOwned(stateDir, removeInboxFile, historyPendingRel, "", []string{name}); err != nil {
				return err
			}
		}
	}
}

func clearLinkState(stateDir string, onRowsRead func(int)) error {
	if err := emptyWaitingStore(stateDir, onRowsRead); err != nil {
		return fmt.Errorf("empty_waiting_store: %w", err)
	}
	if err := clearKeptHistory(stateDir); err != nil {
		return fmt.Errorf("clear_kept_history: %w", err)
	}
	if err := removeBridgeOwned(stateDir, removeRootStateFile, nil, "", []string{groupNamesFileName}); err != nil {
		return fmt.Errorf("remove_group_names: %w", err)
	}
	return nil
}
func clearHelperState(stateDir string) error {
	var names []string
	for name, policy := range bridgeRootFiles {
		if policy.remove {
			names = append(names, name)
		}
	}
	sort.Strings(names)
	for _, name := range names {
		if err := removeBridgeOwned(stateDir, removeRootStateFile, nil, "", []string{name}); err != nil {
			return fmt.Errorf("remove_%s: %w", name, err)
		}
	}
	if err := clearKeptHistory(stateDir); err != nil {
		return fmt.Errorf("clear_kept_history: %w", err)
	}
	return nil
}
