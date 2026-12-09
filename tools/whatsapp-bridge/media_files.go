package main

// Streaming media download and batch hard-linking without holding bytes in
// memory or reusing paths across deliveries (Rule 4).

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"go.mau.fi/whatsmeow"
)

// mediaDownloader streams one attachment into a file (whatsmeow's DownloadMediaWithPathToFile).
type mediaDownloader interface {
	DownloadMediaWithPathToFile(ctx context.Context, directPath string, encFileHash, fileHash, mediaKey []byte, mediaType whatsmeow.MediaType, mmsType string, allowNoHash bool, file whatsmeow.File) error
}

// floorFile stops taking bytes when the volume falls below the free-space
// floor (checked every diskCheckEveryBytes). Does not embed *os.File so
// io.Copy routes through Write via ReadFrom.
type floorFile struct {
	file      *os.File
	floor     *mediaFloor
	dir       string
	unchecked int64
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
	return f.file.Write(p)
}

func (f *floorFile) WriteAt(p []byte, off int64) (int, error) {
	if err := f.room(len(p)); err != nil {
		return 0, err
	}
	return f.file.WriteAt(p, off)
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

func (store *audioMediaStore) download(ctx context.Context, chatJID, messageID, mediaMime string, media whatsmeow.DownloadableMessage) (string, int64, error) {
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
		existing := store.floor.leaf
		if existing == "" {
			store.floor.leaf = leaf
		}
		store.floor.mu.Unlock()
		if existing != "" {
			if cerr := removeBridgeOwned(store.helperDir, removeLeafTree, spoolTmpRel, leaf, nil); cerr != nil {
				log.Printf("olympus-whatsapp-bridge: cleanup spare media leaf %s: %v", leaf, cerr)
			}
			return existing, nil
		}
	}
	store.leaf = leaf
	return leaf, nil
}

func (store *audioMediaStore) downloadPath(ctx context.Context, chatJID, messageID, mediaMime string, request mediaRequest) (string, int64, error) {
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
	defer closeReadOnly(leafRoot)
	subParts := store.relDir[1:]
	kindRoot, err := ensureSubdirInLeaf(leafRoot, subParts...)
	if err != nil {
		return "", 0, err
	}
	defer closeReadOnly(kindRoot)

	suffix, err := randomHex(8)
	if err != nil {
		return "", 0, err
	}
	tmpName := suffix + ".tmp"
	finalRel := append(append([]string(nil), subParts...), tmpName)
	tmp, err := kindRoot.OpenFile(tmpName, os.O_RDWR|os.O_CREATE|os.O_EXCL|noFollowFlag, 0o600)
	if err != nil {
		return "", 0, err
	}
	keep := false
	defer func() {
		if !keep {
			if cerr := removeBridgeOwned(store.helperDir, removeFileInLeaf, spoolTmpRel, leaf, finalRel); cerr != nil {
				log.Printf("olympus-whatsapp-bridge: cleanup staged media %v: %v", finalRel, cerr)
			}
		}
	}()
	if err := tmp.Chmod(0o600); err != nil {
		return "", 0, errors.Join(err, tmp.Close())
	}
	file := &floorFile{file: tmp, floor: store.floor, dir: store.dir}
	if err := store.downloader.DownloadMediaWithPathToFile(ctx, request.directPath, request.encSHA256, request.fileSHA256, request.mediaKey, request.mediaType, "", false, file); err != nil {
		return "", 0, errors.Join(err, tmp.Close())
	}
	info, err := tmp.Stat()
	if err != nil {
		return "", 0, errors.Join(err, tmp.Close())
	}
	if err := tmp.Sync(); err != nil {
		return "", 0, errors.Join(err, tmp.Close())
	}
	if err := tmp.Close(); err != nil {
		return "", 0, err
	}
	chosen, err := nextFreeMediaFileName(store.helperDir, store.relDir, leafRoot, kindRoot, mediaFileStem(chatJID, messageID), extensionFromMime(mediaMime))
	if err != nil {
		return "", 0, err
	}
	if err := renameToNewInRoot(kindRoot, tmpName, chosen); err != nil {
		return "", 0, err
	}
	finalRel = append(append([]string(nil), subParts...), chosen)
	keep = true
	if store.onWrite != nil {
		store.onWrite("media_temp")
	}
	return filepath.ToSlash(filepath.Join(append(append([]string(nil), store.relDir...), chosen)...)), info.Size(), nil
}

// nextFreeMediaFileName picks the first unused name in the run leaf, any
// in-flight batch of that leaf, and spool/media/<kind>/ without hashing or
// reusing paths across deliveries (Rule 4).
func nextFreeMediaFileName(helperDir string, relDir []string, leafRoot, kindRoot *os.Root, stem, ext string) (string, error) {
	existingRoot, err := openTaggedParent(helperDir, relDir...)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return "", err
	}
	if existingRoot != nil {
		defer closeReadOnly(existingRoot)
	}
	subRel := strings.Join(relDir[1:], "/")
	for attempt := 0; attempt < audioMediaNameAttempts; attempt++ {
		name := stem + ext
		if attempt > 0 {
			name = fmt.Sprintf("%s-%d%s", stem, attempt, ext)
		}
		if taken, err := mediaNameTaken(leafRoot, kindRoot, existingRoot, subRel, name); err != nil {
			return "", err
		} else if !taken {
			return name, nil
		}
	}
	token, err := randomHex(8)
	if err != nil {
		return "", err
	}
	return stem + "-" + token + ext, nil
}

func lstatExists(r *os.Root, name string) (bool, error) {
	if r == nil {
		return false, nil
	}
	if _, err := r.Lstat(name); err == nil {
		return true, nil
	} else if !errors.Is(err, os.ErrNotExist) {
		return false, err
	}
	return false, nil
}

func mediaNameTaken(leafRoot, kindRoot, existingRoot *os.Root, subRel, name string) (bool, error) {
	for _, r := range []*os.Root{kindRoot, existingRoot} {
		if ok, err := lstatExists(r, name); err != nil || ok {
			return ok, err
		}
	}
	for _, stage := range []string{"building", "ready"} {
		stageRoot, err := openNoFollowDir(leafRoot, stage)
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			return false, err
		}
		found := false
		err = forEachRootDirName(stageRoot, func(batchID string) error {
			if !found {
				ok, lerr := lstatExists(stageRoot, batchID+"/"+subRel+"/"+name)
				found = ok
				return lerr
			}
			return nil
		})
		closeReadOnly(stageRoot)
		if err != nil || found {
			return found, err
		}
	}
	return false, nil
}

func leafMediaRel(mediaPath string) ([]string, bool) {
	parts := strings.Split(filepath.ToSlash(filepath.Clean(mediaPath)), "/")
	if mediaPath == "" || len(parts) < 3 || parts[0] != spoolDirName || parts[1] != "media" {
		return nil, false
	}
	for _, p := range parts[1:] {
		if checkHelperBaseName(p) != nil {
			return nil, false
		}
	}
	return parts[1:], true
}

func moveMediaIntoBatch(leafRoot *os.Root, batchID, mediaPath string, requireStaged bool) error {
	relParts, ok := leafMediaRel(mediaPath)
	if !ok {
		return fmt.Errorf("invalid staged media path %q", mediaPath)
	}
	srcRel := strings.Join(relParts, "/")
	dstRel := "building/" + batchID + "/" + srcRel
	if exists, err := lstatExists(leafRoot, dstRel); err != nil || exists {
		return err
	}
	info, err := leafRoot.Lstat(srcRel)
	if err != nil {
		if !requireStaged && errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
		return fmt.Errorf("non-regular staged media %q", mediaPath)
	}
	dstParent, err := ensureSubdirInLeaf(leafRoot, append([]string{"building", batchID}, relParts[:len(relParts)-1]...)...)
	if err != nil {
		return err
	}
	closeReadOnly(dstParent)
	return renameToNewInRoot(leafRoot, srcRel, dstRel)
}

func openBatchMediaRoot(stateDir, leaf, batchID string) (*os.Root, error) {
	cur, err := openTaggedLeaf(stateDir, spoolTmpRel, leaf)
	if err != nil {
		return nil, err
	}
	for _, part := range []string{"ready", batchID, "media"} {
		next, err := openNoFollowDir(cur, part)
		closeReadOnly(cur)
		if err != nil {
			return nil, err
		}
		cur = next
	}
	return cur, nil
}

func linkBatchMediaToHandover(stateDir, leaf, batchID string, onWrite func(string)) (int, error) {
	mediaRoot, err := openBatchMediaRoot(stateDir, leaf, batchID)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return 0, nil
		}
		return 0, err
	}
	defer closeReadOnly(mediaRoot)
	spoolRoot, err := openTaggedParent(stateDir, spoolDirName)
	if err != nil {
		return 0, err
	}
	defer closeReadOnly(spoolRoot)

	linked := 0
	for _, kind := range []string{"audio", "images", "video"} {
		names, err := listRegularKindMedia(mediaRoot, kind)
		if err != nil {
			return linked, err
		}
		if len(names) == 0 {
			continue
		}
		dstDir, err := ensureTaggedParent(stateDir, spoolDirName, "media", kind)
		if err != nil {
			return linked, err
		}
		closeReadOnly(dstDir)
		for _, name := range names {
			srcRel := spoolTmpDirName + "/" + leaf + "/ready/" + batchID + "/media/" + kind + "/" + name
			dstRel := "media/" + kind + "/" + name
			if err := linkOrSameInode(spoolRoot, srcRel, dstRel); err != nil {
				return linked, err
			}
			linked++
			if onWrite != nil {
				onWrite("batch_media_linked")
			}
		}
		if err := syncDir(filepath.Join(stateDir, spoolDirName, "media", kind)); err != nil {
			return linked, err
		}
	}
	if linked > 0 && onWrite != nil {
		onWrite("media_after_link")
	}
	return linked, nil
}

func listRegularKindMedia(mediaRoot *os.Root, kind string) ([]string, error) {
	kindRoot, err := openNoFollowDir(mediaRoot, kind)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	defer closeReadOnly(kindRoot)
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
	sort.Strings(names)
	return names, err
}

func linkOrSameInode(root *os.Root, srcRel, dstRel string) error {
	err := root.Link(srcRel, dstRel)
	if err == nil || !errors.Is(err, os.ErrExist) {
		return err
	}
	left, lerr := root.Lstat(dstRel)
	if lerr != nil {
		return lerr
	}
	right, rerr := root.Lstat(srcRel)
	if rerr != nil {
		return rerr
	}
	if left.Mode()&os.ModeSymlink == 0 && right.Mode()&os.ModeSymlink == 0 && os.SameFile(left, right) {
		return nil
	}
	return fmt.Errorf("media path %q already occupied by another file: %w", dstRel, os.ErrExist)
}
