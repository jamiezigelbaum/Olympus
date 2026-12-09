package main

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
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

var (
	errDirNotBridgeOwned = errors.New("directory is not tagged as bridge-owned")
	spoolTmpRel          = []string{spoolDirName, spoolTmpDirName}
	historyPendingRel    = []string{historyPendingDir}
	parentCreateMu       sync.Mutex
)

type removeKind int

const (
	removeFileInLeaf removeKind = iota
	removeDirInLeaf
	removeLeafTree
	removeRootStateFile
)

type replaceKind int

const (
	replaceRootStateFile replaceKind = iota
	replaceFileInLeaf
)

type rootFilePolicy struct {
	write  bool
	remove bool
}

// bridgeRootFiles is the closed table of filenames the bridge may write,
// replace, or remove directly in stateDir (Rule 7). The bridge never walks
// stateDir to remove.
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
	spoolSeqName:               {write: true, remove: true},
	groupNamesFileName:         {write: true, remove: true},
}

func isKnownRootFile(name string) bool {
	_, ok := bridgeRootFiles[name]
	return ok
}

func canWriteRootFile(name string) bool {
	return bridgeRootFiles[name].write
}

func canRemoveRootFile(name string) bool {
	return bridgeRootFiles[name].remove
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

func syncDir(path string) {
	if f, err := os.Open(path); err == nil {
		_ = f.Sync()
		_ = f.Close()
	}
}

func isAllowedLeafParent(rel []string) bool {
	return (len(rel) == 2 && rel[0] == spoolDirName && rel[1] == spoolTmpDirName) ||
		(len(rel) == 1 && rel[0] == historyPendingDir)
}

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

func writePrivateFile(dir *os.Root, name string, payload []byte) error {
	f, err := dir.OpenFile(name, os.O_RDWR|os.O_CREATE|os.O_EXCL|noFollowFlag, 0o600)
	if err != nil {
		return err
	}
	if err := f.Chmod(0o600); err != nil {
		_ = f.Close()
		return err
	}
	if _, err := f.Write(payload); err != nil {
		_ = f.Close()
		return err
	}
	if err := f.Sync(); err != nil {
		_ = f.Close()
		return err
	}
	return f.Close()
}

func ensureTaggedParent(stateDir string, relParts ...string) (*os.Root, error) {
	parentCreateMu.Lock()
	defer parentCreateMu.Unlock()
	return walkTaggedParent(stateDir, true, relParts...)
}

func openTaggedParent(stateDir string, relParts ...string) (*os.Root, error) {
	return walkTaggedParent(stateDir, false, relParts...)
}

// walkTaggedParent walks relParts inside stateDir without following symlinks.
// Every existing directory must carry the bridge tag; when create is true,
// missing segments are created and tagged on creation.
func walkTaggedParent(stateDir string, create bool, relParts ...string) (*os.Root, error) {
	if len(relParts) == 0 {
		return nil, errors.New("parent path cannot be empty")
	}
	cur, err := openHelperDirRoot(stateDir)
	if err != nil {
		return nil, err
	}
	for i, part := range relParts {
		if err := checkHelperBaseName(part); err != nil {
			_ = cur.Close()
			return nil, err
		}
		rel := strings.Join(relParts[:i+1], "/")
		created := false
		info, err := cur.Lstat(part)
		if create && errors.Is(err, os.ErrNotExist) {
			if mkErr := cur.Mkdir(part, 0o700); mkErr != nil && !errors.Is(mkErr, os.ErrExist) {
				_ = cur.Close()
				return nil, mkErr
			} else if mkErr == nil {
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
			return nil, fmt.Errorf("required parent %q is not a directory", rel)
		}
		next, err := cur.OpenRoot(part)
		_ = cur.Close()
		if err != nil {
			return nil, err
		}
		if created {
			if err := writePrivateFile(next, bridgeDirTagName, []byte(bridgeDirTagContent)); err != nil {
				_ = next.Close()
				return nil, err
			}
		} else if !hasOwnedDirTag(next) {
			_ = next.Close()
			return nil, fmt.Errorf("untagged parent directory %q: %w", rel, errDirNotBridgeOwned)
		}
		cur = next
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
	defer parent.Close()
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
	err = writePrivateFile(leafRoot, bridgeDirTagName, []byte(bridgeDirTagContent))
	_ = leafRoot.Close()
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
	defer parent.Close()
	leafRoot, err := openNoFollowDir(parent, leaf)
	if err != nil {
		return nil, err
	}
	if !hasOwnedDirTag(leafRoot) {
		_ = leafRoot.Close()
		return nil, errDirNotBridgeOwned
	}
	return leafRoot, nil
}

func ensureSubdirInLeaf(leafRoot *os.Root, parts ...string) (*os.Root, error) {
	cur, closeCur := leafRoot, false
	for _, part := range parts {
		if err := checkHelperBaseName(part); err != nil {
			if closeCur {
				_ = cur.Close()
			}
			return nil, err
		}
		if _, err := cur.Lstat(part); errors.Is(err, os.ErrNotExist) {
			if mkErr := cur.Mkdir(part, 0o700); mkErr != nil && !errors.Is(mkErr, os.ErrExist) {
				if closeCur {
					_ = cur.Close()
				}
				return nil, mkErr
			}
		}
		next, err := openNoFollowDir(cur, part)
		if closeCur {
			_ = cur.Close()
		}
		if err != nil {
			return nil, err
		}
		cur, closeCur = next, true
	}
	return cur, nil
}

// forEachRootDirName scans a directory in bounded pages so no listing scales
// with the number of pending files (Rule 8).
func forEachRootDirName(root *os.Root, visit func(name string) error) error {
	f, err := root.Open(".")
	if err != nil {
		return err
	}
	defer f.Close()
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

func isTaggedLeafDir(parent *os.Root, name string) bool {
	if !isHex32(name) {
		return false
	}
	sub, err := openNoFollowDir(parent, name)
	if err != nil {
		return false
	}
	tagged := hasOwnedDirTag(sub)
	_ = sub.Close()
	return tagged
}

// forEachTaggedLeaf visits and removes every tagged 32-hex leaf under parentRel
// in bounded pages without retaining a set of visited names (Rule 8). Each
// visit must settle and remove the leaf it is given; an entry that cannot be
// settled stops the bridge with an error.
func forEachTaggedLeaf(stateDir string, parentRel []string, visit func(leaf string) error) error {
	for {
		parent, err := openTaggedParent(stateDir, parentRel...)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) || errors.Is(err, errDirNotBridgeOwned) {
				return nil
			}
			return err
		}
		var page []string
		err = forEachRootDirName(parent, func(name string) error {
			if len(page) >= dirScanPageSize {
				return nil
			}
			if isTaggedLeafDir(parent, name) {
				page = append(page, name)
			}
			return nil
		})
		_ = parent.Close()
		if err != nil || len(page) == 0 {
			return err
		}
		sort.Strings(page)
		for _, leaf := range page {
			if err := visit(leaf); err != nil {
				return err
			}
			checkParent, perr := openTaggedParent(stateDir, parentRel...)
			if perr != nil {
				if errors.Is(perr, os.ErrNotExist) {
					return nil
				}
				return perr
			}
			stillPresent := isTaggedLeafDir(checkParent, leaf)
			_ = checkParent.Close()
			if stillPresent {
				return fmt.Errorf("could not settle leaf %s", leaf)
			}
		}
	}
}

// removeBridgeOwned routes every unlink/rmdir through removeBridgeOwnedAt.
func removeBridgeOwned(stateDir string, kind removeKind, parentRel []string, leaf string, fileRel []string) error {
	return removeBridgeOwnedAt(stateDir, kind, parentRel, leaf, fileRel, nil)
}

// removeBridgeOwnedAt is the bridge's single caller of unlink and rmdir (Rule 7).
// Ownership is a place, never the shape of a filename. Four closed cases only:
//  1. removeFileInLeaf:    one regular file inside a verified tagged 32-hex leaf.
//  2. removeDirInLeaf:     one subdirectory tree inside a verified tagged 32-hex leaf.
//  3. removeLeafTree:      one verified tagged 32-hex leaf tree whole.
//  4. removeRootStateFile: one exact removable filename in bridgeRootFiles.
//
// The bridge never removes anything published in spool/.
func removeBridgeOwnedAt(stateDir string, kind removeKind, parentRel []string, leaf string, fileRel []string, onWrite func(string)) error {
	unlinkOrRmdir := func(r *os.Root, name string) error {
		return r.Remove(name)
	}
	removeRegular := func(r *os.Root, name string) error {
		if err := checkHelperBaseName(name); err != nil {
			return err
		}
		info, err := r.Lstat(name)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				return nil
			}
			return err
		}
		if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
			return fmt.Errorf("refusing non-regular removal %q", name)
		}
		return unlinkOrRmdir(r, name)
	}
	var removeTree func(dir *os.Root, deferTag bool) error
	removeTree = func(dir *os.Root, deferTag bool) error {
		for {
			removedAny := false
			err := forEachRootDirName(dir, func(name string) error {
				if deferTag && name == bridgeDirTagName {
					return nil
				}
				info, err := dir.Lstat(name)
				if err != nil {
					if errors.Is(err, os.ErrNotExist) {
						return nil
					}
					return err
				}
				if info.Mode()&os.ModeSymlink == 0 && info.IsDir() {
					sub, err := dir.OpenRoot(name)
					if err != nil {
						return err
					}
					serr := removeTree(sub, false)
					_ = sub.Close()
					if serr != nil {
						return serr
					}
				}
				if err := unlinkOrRmdir(dir, name); err != nil && !errors.Is(err, os.ErrNotExist) {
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
			if errors.Is(err, os.ErrNotExist) {
				return nil
			}
			return err
		}
		defer func() { _ = cur.Close() }()
		for _, part := range fileRel[:len(fileRel)-1] {
			next, err := openNoFollowDir(cur, part)
			_ = cur.Close()
			cur = next
			if err != nil {
				if errors.Is(err, os.ErrNotExist) {
					return nil
				}
				return err
			}
		}
		target := fileRel[len(fileRel)-1]
		if kind == removeFileInLeaf {
			return removeRegular(cur, target)
		}
		sub, err := openNoFollowDir(cur, target)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				return nil
			}
			return err
		}
		err = removeTree(sub, false)
		_ = sub.Close()
		if err != nil {
			return err
		}
		return unlinkOrRmdir(cur, target)

	case removeLeafTree:
		if !isAllowedLeafParent(parentRel) || !isHex32(leaf) {
			return errDirNotBridgeOwned
		}
		parentRoot, err := openTaggedParent(stateDir, parentRel...)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				return nil
			}
			return err
		}
		defer parentRoot.Close()
		leafRoot, err := openNoFollowDir(parentRoot, leaf)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				return nil
			}
			return err
		}
		if !hasOwnedDirTag(leafRoot) {
			_ = leafRoot.Close()
			return errDirNotBridgeOwned
		}
		if err := removeTree(leafRoot, true); err != nil {
			_ = leafRoot.Close()
			return err
		}
		if onWrite != nil {
			onWrite("leaf_during_removal")
		}
		err = unlinkOrRmdir(leafRoot, bridgeDirTagName)
		_ = leafRoot.Close()
		if err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
		return unlinkOrRmdir(parentRoot, leaf)

	case removeRootStateFile:
		if len(fileRel) != 1 || !canRemoveRootFile(fileRel[0]) {
			return fmt.Errorf("refusing unrecognized helper root removal %v", fileRel)
		}
		root, err := openHelperDirRoot(stateDir)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				return nil
			}
			return err
		}
		defer root.Close()
		return removeRegular(root, fileRel[0])
	}
	return errors.New("unknown removal kind")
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

// replaceBridgeOwned is the bridge's single caller of Rename onto a destination
// that may already exist (Rule 7). Two closed cases only:
//  1. replaceRootStateFile: dstRel is an exact writable root filename in bridgeRootFiles.
//  2. replaceFileInLeaf:    dstRel is a regular file inside a verified tagged leaf.
func replaceBridgeOwned(stateDir string, kind replaceKind, srcRel, dstRel string) error {
	stateRoot, err := openHelperDirRoot(stateDir)
	if err != nil {
		return err
	}
	defer stateRoot.Close()
	switch kind {
	case replaceRootStateFile:
		if err := checkHelperBaseName(dstRel); err != nil {
			return err
		}
		if !canWriteRootFile(dstRel) {
			return fmt.Errorf("refusing unrecognized helper root write %q", dstRel)
		}
		if err := checkRegularOrAbsent(stateRoot, dstRel); err != nil {
			return err
		}
	case replaceFileInLeaf:
		parts := strings.Split(dstRel, "/")
		var parentRel []string
		var leaf string
		var rest []string
		switch {
		case len(parts) >= 3 && parts[0] == historyPendingDir:
			parentRel, leaf, rest = historyPendingRel, parts[1], parts[2:]
		case len(parts) >= 4 && parts[0] == spoolDirName && parts[1] == spoolTmpDirName:
			parentRel, leaf, rest = spoolTmpRel, parts[2], parts[3:]
		default:
			return fmt.Errorf("refusing replace outside bridge leaf: %q", dstRel)
		}
		cur, err := openTaggedLeaf(stateDir, parentRel, leaf)
		if err != nil {
			return err
		}
		for _, part := range rest[:len(rest)-1] {
			next, err := openNoFollowDir(cur, part)
			_ = cur.Close()
			if err != nil {
				return err
			}
			cur = next
		}
		err = checkRegularOrAbsent(cur, rest[len(rest)-1])
		_ = cur.Close()
		if err != nil {
			return err
		}
	default:
		return errors.New("unknown replace kind")
	}
	return stateRoot.Rename(srcRel, dstRel)
}

// renameToNewInRoot moves src to dst inside root only when dst does not exist.
// It never replaces an existing file or directory.
func renameToNewInRoot(root *os.Root, src, dst string) error {
	if _, err := root.Lstat(dst); err == nil {
		return fmt.Errorf("refusing to overwrite existing %q: %w", dst, os.ErrExist)
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return root.Rename(src, dst)
}

// writeFileAtomicInDir writes payload to name inside stateDir without following
// any symlink. name must be a writable entry in bridgeRootFiles. The temporary
// file lives inside spool/.tmp/<leaf>/atomic/.
func writeFileAtomicInDir(stateDir, leaf, name string, payload []byte, beforeRename func()) error {
	if err := checkHelperBaseName(name); err != nil {
		return err
	}
	if !canWriteRootFile(name) {
		return fmt.Errorf("refusing unrecognized helper root write %q", name)
	}
	stateRoot, err := openHelperDirRoot(stateDir)
	if err != nil {
		return err
	}
	defer stateRoot.Close()
	if err := checkRegularOrAbsent(stateRoot, name); err != nil {
		return err
	}
	useLeaf := leaf
	if useLeaf == "" {
		useLeaf, err = createTaggedLeaf(stateDir, spoolTmpRel)
		if err != nil {
			return err
		}
		defer func() { _ = removeBridgeOwned(stateDir, removeLeafTree, spoolTmpRel, useLeaf, nil) }()
	}
	leafRoot, err := openTaggedLeaf(stateDir, spoolTmpRel, useLeaf)
	if err != nil {
		return err
	}
	defer leafRoot.Close()
	atomicDir, err := ensureSubdirInLeaf(leafRoot, "atomic")
	if err != nil {
		return err
	}
	defer atomicDir.Close()
	suffix, err := randomHex(8)
	if err != nil {
		return err
	}
	tmpName := suffix + ".tmp"
	renamed := false
	defer func() {
		if !renamed {
			_ = removeBridgeOwned(stateDir, removeFileInLeaf, spoolTmpRel, useLeaf, []string{"atomic", tmpName})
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
	syncDir(stateDir)
	return nil
}

func isIssuedBatchFile(name string, maxSeq uint64) bool {
	if maxSeq == 0 || len(name) != 26 || !strings.HasSuffix(name, ".jsonl") {
		return false
	}
	n, err := strconv.ParseUint(name[:20], 10, 64)
	return err == nil && n >= 1 && n <= maxSeq
}

func countUnrecognizedInLeafParent(parent *os.Root) int {
	owned := hasOwnedDirTag(parent)
	count := 0
	_ = forEachRootDirName(parent, func(name string) error {
		info, err := parent.Lstat(name)
		if err != nil {
			return nil
		}
		if info.Mode()&os.ModeSymlink == 0 && owned &&
			((info.Mode().IsRegular() && name == bridgeDirTagName) || (info.IsDir() && isTaggedLeafDir(parent, name))) {
			return nil
		}
		count++
		return nil
	})
	return count
}

// countUnrecognizedHelperFiles counts caller or unexpected entries in stateDir
// and the bridge's parent directories in bounded pages without following any
// symlink or modifying anything on disk.
func countUnrecognizedHelperFiles(stateDir string) int {
	stateRoot, err := openHelperDirRoot(stateDir)
	if err != nil {
		return 0
	}
	defer stateRoot.Close()
	count := 0
	_ = forEachRootDirName(stateRoot, func(name string) error {
		info, err := stateRoot.Lstat(name)
		if err != nil {
			return nil
		}
		if info.Mode()&os.ModeSymlink == 0 &&
			((info.IsDir() && (name == spoolDirName || name == historyPendingDir)) ||
				(info.Mode().IsRegular() && isKnownRootFile(name))) {
			return nil
		}
		count++
		return nil
	})
	if histRoot, err := openNoFollowDir(stateRoot, historyPendingDir); err == nil {
		count += countUnrecognizedInLeafParent(histRoot)
		_ = histRoot.Close()
	}
	if spoolRoot, err := openNoFollowDir(stateRoot, spoolDirName); err == nil {
		owned, maxSeq := hasOwnedDirTag(spoolRoot), readSpoolSeq(filepath.Join(stateDir, spoolSeqName))
		_ = forEachRootDirName(spoolRoot, func(name string) error {
			info, err := spoolRoot.Lstat(name)
			if err != nil {
				return nil
			}
			if info.Mode()&os.ModeSymlink != 0 {
				count++
				return nil
			}
			if info.IsDir() && name == spoolTmpDirName {
				if tmpRoot, err := openNoFollowDir(spoolRoot, spoolTmpDirName); err == nil {
					count += countUnrecognizedInLeafParent(tmpRoot)
					_ = tmpRoot.Close()
				}
				return nil
			}
			if info.IsDir() && name == "media" {
				count += countUnrecognizedInMedia(spoolRoot)
				return nil
			}
			if info.Mode().IsRegular() && ((owned && name == bridgeDirTagName) || isIssuedBatchFile(name, maxSeq)) {
				return nil
			}
			count++
			return nil
		})
		_ = spoolRoot.Close()
	}
	return count
}

func countUnrecognizedInMedia(spoolRoot *os.Root) int {
	mediaRoot, err := openNoFollowDir(spoolRoot, "media")
	if err != nil {
		return 0
	}
	defer mediaRoot.Close()
	owned, count := hasOwnedDirTag(mediaRoot), 0
	_ = forEachRootDirName(mediaRoot, func(name string) error {
		info, err := mediaRoot.Lstat(name)
		if err != nil {
			return nil
		}
		if info.Mode()&os.ModeSymlink == 0 && info.IsDir() && (name == "audio" || name == "images" || name == "video") {
			if kindRoot, err := openNoFollowDir(mediaRoot, name); err == nil {
				kindOwned := hasOwnedDirTag(kindRoot)
				_ = forEachRootDirName(kindRoot, func(entry string) error {
					einfo, err := kindRoot.Lstat(entry)
					if err != nil {
						return nil
					}
					if einfo.Mode()&os.ModeSymlink != 0 || !einfo.Mode().IsRegular() || !kindOwned ||
						(strings.HasPrefix(entry, ".") && entry != bridgeDirTagName) {
						count++
					}
					return nil
				})
				_ = kindRoot.Close()
			}
			return nil
		}
		if info.Mode()&os.ModeSymlink == 0 && owned && info.Mode().IsRegular() && name == bridgeDirTagName {
			return nil
		}
		count++
		return nil
	})
	return count
}

// clearHelperState removes removable root state files from the closed table
// and, when includeLeaves is true (caller holds the session lock), tagged
// history-pending leaves. Strictly through the single remover without walking
// stateDir or following symlinks.
func clearHelperState(stateDir string, includeLeaves bool) {
	if stateDir == "" {
		return
	}
	names := make([]string, 0, len(bridgeRootFiles))
	for name, policy := range bridgeRootFiles {
		if policy.remove {
			names = append(names, name)
		}
	}
	sort.Strings(names)
	for _, name := range names {
		_ = removeBridgeOwned(stateDir, removeRootStateFile, nil, "", []string{name})
	}
	if !includeLeaves {
		return
	}
	_ = forEachTaggedLeaf(stateDir, historyPendingRel, func(leaf string) error {
		return removeBridgeOwned(stateDir, removeLeafTree, historyPendingRel, leaf, nil)
	})
}
