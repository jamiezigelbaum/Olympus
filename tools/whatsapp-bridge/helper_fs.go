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
// stateDir to remove. spool-seq orders the hand-over across sessions and is
// never removed or reset by unlink.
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

// closeReadOnly closes a handle opened only for reading (or a directory
// handle, read-only SQL rows handle, or advisory lock release). Every
// read-only close routes here so errcheck excludes only
// (olympus/whatsapp-bridge.readOnlyCloser).release and never Close as a whole.
func closeReadOnly(c io.Closer) {
	readOnly.release(c)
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

func syncDir(path string) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	serr := f.Sync()
	cerr := f.Close()
	if serr != nil {
		return serr
	}
	return cerr
}

func isAllowedLeafParent(rel []string) bool {
	return len(rel) == 2 && rel[0] == spoolDirName &&
		(rel[1] == spoolTmpDirName || rel[1] == historyPendingDirName)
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

// dirOwnershipState inspects dir without following symlinks and distinguishes
// a fully tagged bridge directory, an unfinished bridge make (empty, or
// containing only a prefix of the bridge tag), and anything else untagged. Any
// real I/O error is returned rather than treated as untagged (Rule 5).
func dirOwnershipState(dir *os.Root) (dirOwnership, error) {
	info, err := dir.Lstat(bridgeDirTagName)
	if err == nil {
		if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
			return dirUntagged, nil
		}
		raw, rerr := dir.ReadFile(bridgeDirTagName)
		if rerr != nil {
			return dirUntagged, rerr
		}
		if string(raw) == bridgeDirTagContent {
			return dirOwned, nil
		}
		if len(raw) < len(bridgeDirTagContent) && strings.HasPrefix(bridgeDirTagContent, string(raw)) {
			onlyTag, oerr := dirContainsOnlyOptionalName(dir, bridgeDirTagName)
			if oerr != nil {
				return dirUntagged, oerr
			}
			if onlyTag {
				return dirUnfinishedMake, nil
			}
		}
		return dirUntagged, nil
	}
	if !errors.Is(err, os.ErrNotExist) {
		return dirUntagged, err
	}
	empty, eerr := dirContainsOnlyOptionalName(dir, "")
	if eerr != nil {
		return dirUntagged, eerr
	}
	if empty {
		return dirUnfinishedMake, nil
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
	if len(names) == 0 {
		return true, nil
	}
	return allowed != "" && len(names) == 1 && names[0] == allowed, nil
}

func writeTagFile(dir *os.Root, allowFinish bool) error {
	flags := os.O_RDWR | os.O_CREATE | os.O_EXCL | noFollowFlag
	truncate := false
	if allowFinish {
		info, err := dir.Lstat(bridgeDirTagName)
		if err == nil {
			if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
				return fmt.Errorf("refusing non-regular tag %q", bridgeDirTagName)
			}
			flags = os.O_RDWR | noFollowFlag
			truncate = true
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
	if err := f.Chmod(0o600); err != nil {
		return errors.Join(err, f.Close())
	}
	if truncate {
		if err := f.Truncate(0); err != nil {
			return errors.Join(err, f.Close())
		}
	}
	if _, err := f.Write(payload); err != nil {
		return errors.Join(err, f.Close())
	}
	if err := f.Sync(); err != nil {
		return errors.Join(err, f.Close())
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
// missing segments are created and tagged on creation, and an unfinished make
// (empty or containing only a prefix of the bridge tag) is finished (Rule 7).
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
		rel := strings.Join(relParts[:i+1], "/")
		created := false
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
		if err != nil {
			closeReadOnly(cur)
			return nil, err
		}
		if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
			closeReadOnly(cur)
			return nil, fmt.Errorf("required parent %q is not a directory", rel)
		}
		next, err := cur.OpenRoot(part)
		closeReadOnly(cur)
		if err != nil {
			return nil, err
		}
		nextPath := filepath.Join(curPath, part)
		if created {
			if err := writeTagFile(next, false); err != nil {
				closeReadOnly(next)
				return nil, err
			}
			if err := syncDir(nextPath); err != nil {
				closeReadOnly(next)
				return nil, err
			}
			if err := syncDir(curPath); err != nil {
				closeReadOnly(next)
				return nil, err
			}
		} else {
			state, serr := dirOwnershipState(next)
			if serr != nil {
				closeReadOnly(next)
				return nil, serr
			}
			switch state {
			case dirOwned:
			case dirUnfinishedMake:
				if !create {
					closeReadOnly(next)
					return nil, fmt.Errorf("untagged parent directory %q: %w", rel, errDirNotBridgeOwned)
				}
				if err := writeTagFile(next, true); err != nil {
					closeReadOnly(next)
					return nil, err
				}
				if err := syncDir(nextPath); err != nil {
					closeReadOnly(next)
					return nil, err
				}
			default:
				closeReadOnly(next)
				return nil, fmt.Errorf("untagged parent directory %q: %w", rel, errDirNotBridgeOwned)
			}
		}
		cur = next
		curPath = nextPath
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
	err = writeTagFile(leafRoot, false)
	closeReadOnly(leafRoot)
	if err != nil {
		return "", err
	}
	parentPath := filepath.Join(append([]string{stateDir}, parentRel...)...)
	if err := syncDir(filepath.Join(parentPath, leaf)); err != nil {
		return "", err
	}
	if err := syncDir(parentPath); err != nil {
		return "", err
	}
	return leaf, nil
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
	state, err := dirOwnershipState(leafRoot)
	if err != nil {
		closeReadOnly(leafRoot)
		return nil, err
	}
	if state != dirOwned {
		closeReadOnly(leafRoot)
		return nil, errDirNotBridgeOwned
	}
	return leafRoot, nil
}

func ensureSubdirInLeaf(leafRoot *os.Root, parts ...string) (*os.Root, error) {
	cur, closeCur := leafRoot, false
	for _, part := range parts {
		if err := checkHelperBaseName(part); err != nil {
			if closeCur {
				closeReadOnly(cur)
			}
			return nil, err
		}
		if _, err := cur.Lstat(part); errors.Is(err, os.ErrNotExist) {
			if mkErr := cur.Mkdir(part, 0o700); mkErr != nil && !errors.Is(mkErr, os.ErrExist) {
				if closeCur {
					closeReadOnly(cur)
				}
				return nil, mkErr
			}
		} else if err != nil {
			if closeCur {
				closeReadOnly(cur)
			}
			return nil, err
		}
		next, err := openNoFollowDir(cur, part)
		if closeCur {
			closeReadOnly(cur)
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

func leafDirState(parent *os.Root, name string) (dirOwnership, error) {
	if !isHex32(name) {
		return dirUntagged, nil
	}
	info, err := parent.Lstat(name)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return dirUntagged, nil
		}
		return dirUntagged, err
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
		return dirUntagged, nil
	}
	sub, err := parent.OpenRoot(name)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return dirUntagged, nil
		}
		return dirUntagged, err
	}
	state, serr := dirOwnershipState(sub)
	closeReadOnly(sub)
	return state, serr
}

// forEachTaggedLeaf visits and settles every tagged 32-hex leaf under
// parentRel in bounded pages without retaining a set of visited names
// (Rule 8), and reaps any unfinished-make or stranded-after-tag-unlink empty
// generated leaf via removeUnfinishedLeaf (Rule 7). Any I/O error stops the
// scan immediately (Rule 5).
func forEachTaggedLeaf(stateDir string, parentRel []string, visit func(leaf string) error) error {
	return forEachTaggedLeafAt(stateDir, parentRel, nil, visit)
}

func forEachTaggedLeafAt(stateDir string, parentRel []string, onWrite func(string), visit func(leaf string) error) error {
	for {
		parent, err := openTaggedParent(stateDir, parentRel...)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				return nil
			}
			return err
		}
		var ownedPage, unfinishedPage []string
		err = forEachRootDirName(parent, func(name string) error {
			if name == bridgeDirTagName || !isHex32(name) {
				return nil
			}
			if len(ownedPage) >= dirScanPageSize && len(unfinishedPage) >= dirScanPageSize {
				return nil
			}
			state, serr := leafDirState(parent, name)
			if serr != nil {
				return serr
			}
			switch state {
			case dirOwned:
				if len(ownedPage) < dirScanPageSize {
					ownedPage = append(ownedPage, name)
				}
			case dirUnfinishedMake:
				if len(unfinishedPage) < dirScanPageSize {
					unfinishedPage = append(unfinishedPage, name)
				}
			}
			return nil
		})
		closeReadOnly(parent)
		if err != nil {
			return err
		}
		if len(unfinishedPage) == 0 && len(ownedPage) == 0 {
			return nil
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
				if errors.Is(perr, os.ErrNotExist) {
					return nil
				}
				return perr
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

// removeBridgeOwned routes every unlink/rmdir through removeBridgeOwnedAt.
func removeBridgeOwned(stateDir string, kind removeKind, parentRel []string, leaf string, fileRel []string) error {
	return removeBridgeOwnedAt(stateDir, kind, parentRel, leaf, fileRel, nil)
}

// removeBridgeOwnedAt is the bridge's single caller of unlink and rmdir (Rule 7).
// Ownership is a place, never the shape of a filename. Five closed cases only:
//  1. removeFileInLeaf:     one regular file inside a verified tagged 32-hex leaf.
//  2. removeDirInLeaf:      one subdirectory tree inside a verified tagged 32-hex leaf.
//  3. removeLeafTree:       one verified tagged 32-hex leaf tree whole.
//  4. removeUnfinishedLeaf: one empty or partial-tag-only 32-hex dir in a tagged parent.
//  5. removeRootStateFile:  one exact removable filename in bridgeRootFiles.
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
		err = unlinkOrRmdir(r, name)
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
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
					closeReadOnly(sub)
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
		defer func() { closeReadOnly(cur) }()
		for _, part := range fileRel[:len(fileRel)-1] {
			next, err := openNoFollowDir(cur, part)
			closeReadOnly(cur)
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
		closeReadOnly(sub)
		if err != nil {
			return err
		}
		err = unlinkOrRmdir(cur, target)
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err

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
		defer closeReadOnly(parentRoot)
		leafRoot, err := openNoFollowDir(parentRoot, leaf)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				return nil
			}
			return err
		}
		state, serr := dirOwnershipState(leafRoot)
		if serr != nil {
			closeReadOnly(leafRoot)
			return serr
		}
		if state != dirOwned {
			closeReadOnly(leafRoot)
			return errDirNotBridgeOwned
		}
		if err := removeTree(leafRoot, true); err != nil {
			closeReadOnly(leafRoot)
			return err
		}
		if onWrite != nil {
			onWrite("leaf_during_removal")
		}
		err = unlinkOrRmdir(leafRoot, bridgeDirTagName)
		closeReadOnly(leafRoot)
		if err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
		err = unlinkOrRmdir(parentRoot, leaf)
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err

	case removeUnfinishedLeaf:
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
		defer closeReadOnly(parentRoot)
		leafRoot, err := openNoFollowDir(parentRoot, leaf)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				return nil
			}
			return err
		}
		state, serr := dirOwnershipState(leafRoot)
		if serr != nil {
			closeReadOnly(leafRoot)
			return serr
		}
		if state != dirUnfinishedMake {
			closeReadOnly(leafRoot)
			return errDirNotBridgeOwned
		}
		err = removeRegular(leafRoot, bridgeDirTagName)
		closeReadOnly(leafRoot)
		if err != nil {
			return err
		}
		err = unlinkOrRmdir(parentRoot, leaf)
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err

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
		defer closeReadOnly(root)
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
	defer closeReadOnly(stateRoot)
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
		case len(parts) >= 4 && parts[0] == spoolDirName && parts[1] == historyPendingDirName:
			parentRel, leaf, rest = historyPendingRel, parts[2], parts[3:]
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
			closeReadOnly(cur)
			if err != nil {
				return err
			}
			cur = next
		}
		err = checkRegularOrAbsent(cur, rest[len(rest)-1])
		closeReadOnly(cur)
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
func writeFileAtomicInDir(stateDir, leaf, name string, payload []byte, beforeRename func()) (retErr error) {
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
	defer closeReadOnly(stateRoot)
	if err := checkRegularOrAbsent(stateRoot, name); err != nil {
		return err
	}
	useLeaf := leaf
	if useLeaf == "" {
		useLeaf, err = createTaggedLeaf(stateDir, spoolTmpRel)
		if err != nil {
			return err
		}
		defer func() {
			if cerr := removeBridgeOwned(stateDir, removeLeafTree, spoolTmpRel, useLeaf, nil); cerr != nil && retErr == nil {
				retErr = cerr
			}
		}()
	}
	leafRoot, err := openTaggedLeaf(stateDir, spoolTmpRel, useLeaf)
	if err != nil {
		return err
	}
	defer closeReadOnly(leafRoot)
	atomicDir, err := ensureSubdirInLeaf(leafRoot, "atomic")
	if err != nil {
		return err
	}
	defer closeReadOnly(atomicDir)
	suffix, err := randomHex(8)
	if err != nil {
		return err
	}
	tmpName := suffix + ".tmp"
	renamed := false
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
	n, err := strconv.ParseUint(name[:20], 10, 64)
	if err != nil || n < 1 || n > maxSeq {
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

func countUnrecognizedInLeafParent(parent *os.Root) (int, error) {
	state, err := dirOwnershipState(parent)
	if err != nil {
		return 0, err
	}
	owned := state == dirOwned
	count := 0
	err = forEachRootDirName(parent, func(name string) error {
		info, lerr := parent.Lstat(name)
		if lerr != nil {
			if errors.Is(lerr, os.ErrNotExist) {
				return nil
			}
			return lerr
		}
		if info.Mode()&os.ModeSymlink == 0 && owned {
			if info.Mode().IsRegular() && name == bridgeDirTagName {
				return nil
			}
			if info.IsDir() {
				lstate, serr := leafDirState(parent, name)
				if serr != nil {
					return serr
				}
				if lstate == dirOwned {
					return nil
				}
			}
		}
		count++
		return nil
	})
	return count, err
}

// countUnrecognizedHelperFiles counts caller or unexpected entries in stateDir
// and the bridge's parent directories in bounded pages without following any
// symlink or modifying anything on disk.
func countUnrecognizedHelperFiles(stateDir string) (int, error) {
	stateRoot, err := openHelperDirRoot(stateDir)
	if err != nil {
		return 0, err
	}
	defer closeReadOnly(stateRoot)
	count := 0
	var firstErr error
	recordErr := func(e error) {
		if e != nil && firstErr == nil {
			firstErr = e
		}
	}
	err = forEachRootDirName(stateRoot, func(name string) error {
		info, lerr := stateRoot.Lstat(name)
		if lerr != nil {
			if errors.Is(lerr, os.ErrNotExist) {
				return nil
			}
			return lerr
		}
		if info.Mode()&os.ModeSymlink == 0 {
			if info.IsDir() && name == spoolDirName {
				return nil
			}
			if info.Mode().IsRegular() && isKnownRootFile(name) {
				return nil
			}
			if info.IsDir() && name == "history-pending" {
				// Legacy root directory from before Rule 3: never written or
				// removed; if tagged, count its unrecognized contents read-only.
				if legacy, oerr := openNoFollowDir(stateRoot, name); oerr == nil {
					lstate, serr := dirOwnershipState(legacy)
					if serr == nil && lstate == dirOwned {
						n, cerr := countUnrecognizedInLeafParent(legacy)
						closeReadOnly(legacy)
						count += n
						recordErr(cerr)
						return nil
					}
					closeReadOnly(legacy)
				}
			}
		}
		count++
		return nil
	})
	recordErr(err)

	if spoolRoot, serr := openNoFollowDir(stateRoot, spoolDirName); serr == nil {
		sstate, oerr := dirOwnershipState(spoolRoot)
		recordErr(oerr)
		owned := oerr == nil && sstate == dirOwned
		var maxSeq uint64
		if rawSeq, qerr := stateRoot.ReadFile(spoolSeqName); qerr == nil {
			if n, perr := strconv.ParseUint(strings.TrimSpace(string(rawSeq)), 10, 64); perr == nil {
				maxSeq = n
			} else {
				recordErr(perr)
			}
		} else if !errors.Is(qerr, os.ErrNotExist) {
			recordErr(qerr)
		}
		serr = forEachRootDirName(spoolRoot, func(name string) error {
			info, lerr := spoolRoot.Lstat(name)
			if lerr != nil {
				if errors.Is(lerr, os.ErrNotExist) {
					return nil
				}
				return lerr
			}
			if info.Mode()&os.ModeSymlink != 0 {
				count++
				return nil
			}
			if info.IsDir() && (name == spoolTmpDirName || name == historyPendingDirName) {
				if subRoot, oerr := openNoFollowDir(spoolRoot, name); oerr == nil {
					n, cerr := countUnrecognizedInLeafParent(subRoot)
					closeReadOnly(subRoot)
					count += n
					recordErr(cerr)
				} else if !errors.Is(oerr, os.ErrNotExist) {
					recordErr(oerr)
				}
				return nil
			}
			if info.IsDir() && name == "media" {
				n, cerr := countUnrecognizedInMedia(spoolRoot)
				count += n
				recordErr(cerr)
				return nil
			}
			if info.Mode().IsRegular() && ((owned && name == bridgeDirTagName) || isIssuedBatchFile(spoolRoot, name, maxSeq)) {
				return nil
			}
			count++
			return nil
		})
		recordErr(serr)
		closeReadOnly(spoolRoot)
	} else if !errors.Is(serr, os.ErrNotExist) {
		recordErr(serr)
	}
	return count, firstErr
}

func countUnrecognizedInMedia(spoolRoot *os.Root) (int, error) {
	mediaRoot, err := openNoFollowDir(spoolRoot, "media")
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return 0, nil
		}
		return 0, err
	}
	defer closeReadOnly(mediaRoot)
	mstate, err := dirOwnershipState(mediaRoot)
	if err != nil {
		return 0, err
	}
	owned, count := mstate == dirOwned, 0
	var firstErr error
	recordErr := func(e error) {
		if e != nil && firstErr == nil {
			firstErr = e
		}
	}
	err = forEachRootDirName(mediaRoot, func(name string) error {
		info, lerr := mediaRoot.Lstat(name)
		if lerr != nil {
			if errors.Is(lerr, os.ErrNotExist) {
				return nil
			}
			return lerr
		}
		if info.Mode()&os.ModeSymlink == 0 && info.IsDir() && (name == "audio" || name == "images" || name == "video") {
			if kindRoot, oerr := openNoFollowDir(mediaRoot, name); oerr == nil {
				kstate, kerr := dirOwnershipState(kindRoot)
				recordErr(kerr)
				kindOwned := kerr == nil && kstate == dirOwned
				kerr = forEachRootDirName(kindRoot, func(entry string) error {
					einfo, elerr := kindRoot.Lstat(entry)
					if elerr != nil {
						if errors.Is(elerr, os.ErrNotExist) {
							return nil
						}
						return elerr
					}
					if einfo.Mode()&os.ModeSymlink != 0 || !einfo.Mode().IsRegular() || !kindOwned ||
						(strings.HasPrefix(entry, ".") && entry != bridgeDirTagName) {
						count++
					}
					return nil
				})
				recordErr(kerr)
				closeReadOnly(kindRoot)
			} else if !errors.Is(oerr, os.ErrNotExist) {
				recordErr(oerr)
			}
			return nil
		}
		if info.Mode()&os.ModeSymlink == 0 && owned && info.Mode().IsRegular() && name == bridgeDirTagName {
			return nil
		}
		count++
		return nil
	})
	recordErr(err)
	return count, firstErr
}

// clearKeptHistory removes every kept-history leaf under spool/.history-pending/
// while holding the session lock.
func clearKeptHistory(stateDir string) error {
	return forEachTaggedLeaf(stateDir, historyPendingRel, func(leaf string) error {
		return removeBridgeOwned(stateDir, removeLeafTree, historyPendingRel, leaf, nil)
	})
}

// clearLinkState clears state belonging to a link (waiting table, kept
// history, and group-name snapshot) while leaving spool-seq and published
// hand-over batches intact (Rule 6). Caller must hold bridge.lock.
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

// clearHelperState removes removable root state files from the closed table
// (leaving bridge.lock and spool-seq intact) and, when includeLeaves is true
// (caller holds the session lock), kept-history leaves. Returns the first
// error instead of swallowing it (Rule 5 and Rule 6).
func clearHelperState(stateDir string, includeLeaves bool) error {
	if stateDir == "" {
		return nil
	}
	names := make([]string, 0, len(bridgeRootFiles))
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
	if !includeLeaves {
		return nil
	}
	if err := clearKeptHistory(stateDir); err != nil {
		return fmt.Errorf("clear_kept_history: %w", err)
	}
	return nil
}
