package main

// Saving one piece of media, whatever its size, without ever holding it in
// memory and without placing it in the hand-over before its batch is synced.
//
//   - A download streams into the run's leaf spool/.tmp/<leaf>/media/<kind>/
//     (whatsmeow's DownloadMediaWithPathToFile, never Download), through a
//     writer that stops when the volume falls below its free-space floor.
//   - Media enters the hand-over only when writeBatch links each file a synced
//     batch names into spool/media/<kind>/, renames the batch in, and unlinks
//     the leaf's copy.

import (
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync/atomic"
	"time"

	"go.mau.fi/whatsmeow"
)

// mediaDownloader streams one attachment into a file (whatsmeow's DownloadMediaWithPathToFile).
type mediaDownloader interface {
	DownloadMediaWithPathToFile(
		ctx context.Context,
		directPath string,
		encFileHash, fileHash, mediaKey []byte,
		mediaType whatsmeow.MediaType,
		mmsType string,
		allowNoHash bool,
		file whatsmeow.File,
	) error
}

// floorFile is a file writer that stops taking bytes when the volume it is on
// falls below the free-space floor, checked every diskCheckEveryBytes. It
// does not embed *os.File so io.Copy routes through Write via ReadFrom.
type floorFile struct {
	file      *os.File
	floor     *mediaFloor
	dir       string
	unchecked int64
	progress  *atomic.Int64
}

func (f *floorFile) Read(p []byte) (int, error)                   { return f.file.Read(p) }
func (f *floorFile) ReadAt(p []byte, off int64) (int, error)      { return f.file.ReadAt(p, off) }
func (f *floorFile) Seek(offset int64, whence int) (int64, error) { return f.file.Seek(offset, whence) }
func (f *floorFile) Stat() (os.FileInfo, error)                   { return f.file.Stat() }
func (f *floorFile) Truncate(size int64) error                    { return f.file.Truncate(size) }

func (f *floorFile) room(n int) error {
	f.unchecked += int64(n)
	if f.unchecked < diskCheckEveryBytes {
		return nil
	}
	f.unchecked = 0
	if !f.floor.hasRoom(f.dir) {
		return errWaitingForDisk
	}
	return nil
}

func (f *floorFile) Write(p []byte) (int, error) {
	if err := f.room(len(p)); err != nil {
		return 0, err
	}
	f.wrote()
	return f.file.Write(p)
}

func (f *floorFile) WriteAt(p []byte, off int64) (int, error) {
	if err := f.room(len(p)); err != nil {
		return 0, err
	}
	f.wrote()
	return f.file.WriteAt(p, off)
}

func (f *floorFile) wrote() {
	if f.progress != nil {
		f.progress.Store(time.Now().UnixNano())
	}
}

func (f *floorFile) ReadFrom(r io.Reader) (int64, error) {
	buf := make([]byte, 32*1024)
	var total int64
	for {
		n, err := r.Read(buf)
		if n > 0 {
			written, werr := f.Write(buf[:n])
			total += int64(written)
			if werr != nil {
				return total, werr
			}
		}
		if errors.Is(err, io.EOF) {
			return total, nil
		}
		if err != nil {
			return total, err
		}
	}
}

func (store *audioMediaStore) download(ctx context.Context, chatJID string, messageID string, mediaMime string, media whatsmeow.DownloadableMessage) (string, int64, error) {
	return store.downloadPath(ctx, chatJID, messageID, mediaMime, requestOf(media))
}

func (store *audioMediaStore) ensureLeaf() (string, error) {
	if store.leaf != "" {
		return store.leaf, nil
	}
	if store.floor != nil {
		store.floor.mu.Lock()
		leaf := store.floor.leaf
		store.floor.mu.Unlock()
		if leaf != "" {
			return leaf, nil
		}
	}
	leaf, err := createTaggedLeaf(store.helperDir, spoolTmpRel)
	if err != nil {
		return "", err
	}
	if store.floor != nil {
		store.floor.mu.Lock()
		if store.floor.leaf == "" {
			store.floor.leaf = leaf
		} else {
			existing := store.floor.leaf
			store.floor.mu.Unlock()
			_ = removeBridgeOwned(store.helperDir, removeLeafTree, spoolTmpRel, leaf, nil)
			return existing, nil
		}
		store.floor.mu.Unlock()
	}
	store.leaf = leaf
	return leaf, nil
}

// downloadPath streams one attachment into the run's leaf spool/.tmp/<leaf>/media/<kind>/.
// It returns the future helper-relative hand-over path (spool/media/<kind>/<file>)
// and byte count; writeBatch links the file from the leaf into spool/ with its batch.
func (store *audioMediaStore) downloadPath(ctx context.Context, chatJID string, messageID string, mediaMime string, request mediaRequest) (string, int64, error) {
	if !store.floor.hasRoom(store.dir) {
		return "", 0, errWaitingForDisk
	}
	leaf, err := store.ensureLeaf()
	if err != nil {
		return "", 0, err
	}
	leafRoot, err := openTaggedLeaf(store.helperDir, spoolTmpRel, leaf)
	if err != nil {
		return "", 0, err
	}
	defer leafRoot.Close()
	subParts := store.relDir[1:] // ["media", kind]
	kindRoot, err := ensureSubdirInLeaf(leafRoot, subParts...)
	if err != nil {
		return "", 0, err
	}
	defer kindRoot.Close()

	stem := mediaFileStem(chatJID, messageID)
	ext := extensionFromMime(mediaMime)
	suffix, err := randomHex(8)
	if err != nil {
		return "", 0, err
	}
	tmpName := suffix + ".tmp"
	tmpRel := append(append([]string(nil), subParts...), tmpName)
	tmp, err := kindRoot.OpenFile(tmpName, os.O_RDWR|os.O_CREATE|os.O_EXCL|noFollowFlag, 0o600)
	if err != nil {
		return "", 0, err
	}
	finalRel := tmpRel
	keep := false
	defer func() {
		if !keep {
			_ = removeBridgeOwned(store.helperDir, removeFileInLeaf, spoolTmpRel, leaf, finalRel)
		}
	}()
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		return "", 0, err
	}
	file := &floorFile{file: tmp, floor: store.floor, dir: store.dir}
	if err := store.downloader.DownloadMediaWithPathToFile(ctx, request.directPath, request.encSHA256, request.fileSHA256, request.mediaKey, request.mediaType, "", false, file); err != nil {
		_ = tmp.Close()
		return "", 0, err
	}
	info, err := tmp.Stat()
	if err != nil {
		_ = tmp.Close()
		return "", 0, err
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return "", 0, err
	}
	if err := tmp.Close(); err != nil {
		return "", 0, err
	}
	chosen, err := chooseMediaFileName(store.helperDir, store.relDir, kindRoot, tmpName, stem, ext)
	if err != nil {
		return "", 0, err
	}
	if _, statErr := kindRoot.Lstat(chosen); errors.Is(statErr, os.ErrNotExist) {
		if err := renameToNewInRoot(kindRoot, tmpName, chosen); err != nil {
			return "", 0, err
		}
		finalRel = append(append([]string(nil), subParts...), chosen)
		keep = true
	} else if statErr != nil {
		return "", 0, statErr
	}
	if store.onWrite != nil {
		store.onWrite("media_temp")
	}
	rel := filepath.ToSlash(filepath.Join(append(append([]string(nil), store.relDir...), chosen)...))
	return rel, info.Size(), nil
}

func chooseMediaFileName(helperDir string, relDir []string, kindRoot *os.Root, tmpName, stem, ext string) (string, error) {
	tmpHash, err := rootFileDigest(kindRoot, tmpName)
	if err != nil {
		return "", err
	}
	existingRoot, _ := openTaggedParent(helperDir, relDir...)
	if existingRoot != nil {
		defer existingRoot.Close()
	}
	for attempt := 0; attempt < audioMediaNameAttempts; attempt++ {
		name := stem + ext
		if attempt > 0 {
			name = fmt.Sprintf("%s-%d%s", stem, attempt, ext)
		}
		if _, err := kindRoot.Lstat(name); err == nil {
			if h, herr := rootFileDigest(kindRoot, name); herr != nil || !bytes.Equal(h, tmpHash) {
				continue
			}
		}
		if existingRoot != nil {
			if _, err := existingRoot.Lstat(name); err == nil {
				if h, herr := rootFileDigest(existingRoot, name); herr != nil || !bytes.Equal(h, tmpHash) {
					continue
				}
			}
		}
		return name, nil
	}
	return "", fmt.Errorf("no free media file name for %s", stem)
}

func leafMediaRel(mediaPath string) ([]string, bool) {
	if mediaPath == "" {
		return nil, false
	}
	clean := filepath.ToSlash(filepath.Clean(mediaPath))
	parts := strings.Split(clean, "/")
	if len(parts) < 3 || parts[0] != spoolDirName || parts[1] != "media" {
		return nil, false
	}
	for _, p := range parts[1:] {
		if checkHelperBaseName(p) != nil {
			return nil, false
		}
	}
	return parts[1:], true
}

// moveMediaIntoBatch moves one downloaded media file from the run leaf's
// staging folder (spool/.tmp/<leaf>/media/<kind>/<file>) into a batch directory
// being built (spool/.tmp/<leaf>/building/<batchID>/media/<kind>/<file>).
func moveMediaIntoBatch(leafRoot *os.Root, batchID, mediaPath string) error {
	relParts, ok := leafMediaRel(mediaPath)
	if !ok {
		return nil
	}
	srcRel := strings.Join(relParts, "/")
	info, err := leafRoot.Lstat(srcRel)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
		return fmt.Errorf("non-regular staged media %q", mediaPath)
	}
	dstParentParts := append([]string{"building", batchID}, relParts[:len(relParts)-1]...)
	dstParent, err := ensureSubdirInLeaf(leafRoot, dstParentParts...)
	if err != nil {
		return err
	}
	_ = dstParent.Close()
	dstRel := "building/" + batchID + "/" + srcRel
	if _, err := leafRoot.Lstat(dstRel); err == nil {
		return nil
	}
	return renameToNewInRoot(leafRoot, srcRel, dstRel)
}

// linkBatchMediaToHandover hard-links every media file held in a ready batch
// directory (spool/.tmp/<leaf>/ready/<batchID>/media/<kind>/<file>) into the
// hand-over's media place (spool/media/<kind>/<file>). A link already present
// with identical bytes is treated as done.
func linkBatchMediaToHandover(stateDir, leaf, batchID string, onWrite func(string)) (int, error) {
	leafRoot, err := openTaggedLeaf(stateDir, spoolTmpRel, leaf)
	if err != nil {
		return 0, err
	}
	defer leafRoot.Close()
	readyRoot, err := openNoFollowDir(leafRoot, "ready")
	if err != nil {
		return 0, err
	}
	defer readyRoot.Close()
	batchRoot, err := openNoFollowDir(readyRoot, batchID)
	if err != nil {
		return 0, err
	}
	defer batchRoot.Close()
	mediaRoot, err := openNoFollowDir(batchRoot, "media")
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return 0, nil
		}
		return 0, err
	}
	defer mediaRoot.Close()

	spoolRoot, err := openTaggedParent(stateDir, spoolDirName)
	if err != nil {
		return 0, err
	}
	defer spoolRoot.Close()

	linked := 0
	for _, kind := range []string{"audio", "images", "video"} {
		kindRoot, err := openNoFollowDir(mediaRoot, kind)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				continue
			}
			return linked, err
		}
		var names []string
		err = forEachRootDirName(kindRoot, func(name string) error {
			info, lerr := kindRoot.Lstat(name)
			if lerr != nil {
				return lerr
			}
			if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
				return fmt.Errorf("non-regular batch media %q", name)
			}
			names = append(names, name)
			return nil
		})
		_ = kindRoot.Close()
		if err != nil {
			return linked, err
		}
		if len(names) == 0 {
			continue
		}
		sort.Strings(names)
		dstDir, err := ensureTaggedParent(stateDir, spoolDirName, "media", kind)
		if err != nil {
			return linked, err
		}
		_ = dstDir.Close()
		for _, name := range names {
			srcRel := spoolTmpDirName + "/" + leaf + "/ready/" + batchID + "/media/" + kind + "/" + name
			dstRel := "media/" + kind + "/" + name
			if err := spoolRoot.Link(srcRel, dstRel); err != nil {
				if !(errors.Is(err, os.ErrExist) && sameRootFileContent(spoolRoot, dstRel, srcRel)) {
					return linked, err
				}
			}
			linked++
			if onWrite != nil {
				onWrite("batch_media_linked")
			}
		}
		syncDir(filepath.Join(stateDir, spoolDirName, "media", kind))
	}
	if linked > 0 && onWrite != nil {
		onWrite("media_after_link")
	}
	return linked, nil
}

func sameRootFileContent(root *os.Root, a string, b string) bool {
	left, err := rootFileDigest(root, a)
	if err != nil {
		return false
	}
	right, err := rootFileDigest(root, b)
	return err == nil && bytes.Equal(left, right)
}

func rootFileDigest(root *os.Root, name string) ([]byte, error) {
	file, err := root.Open(name)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	hash := sha256.New()
	if _, err := io.Copy(hash, file); err != nil {
		return nil, err
	}
	return hash.Sum(nil), nil
}
