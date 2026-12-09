package main

// Saving one piece of media, whatever its size, without ever holding it in
// memory and without leaving a copy behind.
//
//   - A download streams into a temp file in the media folder (whatsmeow's
//     DownloadMediaWithPathToFile, never Download, which reads it all into
//     memory), through a writer that stops when the volume falls below its
//     free-space floor (media_waiting.go). There is no size bound.
//   - Every temp has one known name:
//     `.olympus-media-<pid>-<boot>-<stem>-<random>.tmp`, where boot is this
//     boot's nonce (a pid is unique only within a boot) and the stem is the
//     message's file stem (mediaFileStem). Every failure path removes it. A
//     temp whose writer is alive in this boot is never swept, however long
//     its download stalls; one whose writer is gone (its pid dead, or of
//     another boot) is swept at start, and Olympus sweeps the same before
//     Secrets clearing and removes a Secret message's temps by its stem. A
//     temp named another way (an older build's) is swept once it is older
//     than mediaTempMaxAge.
//   - The final step links rather than renames, so an existing file is never
//     overwritten: identical bytes (a re-delivered message) reuse it,
//     different bytes take the next free "-N" name.

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"time"

	"go.mau.fi/whatsmeow"
)

const (
	mediaTempPrefix = ".olympus-media-"
	mediaTempSuffix = ".tmp"
	// A temp of an older build (no writer named) older than this is a leftover.
	mediaTempMaxAge = 30 * time.Minute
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

// floorFile is a temp file that stops taking bytes when the volume it is on
// falls below the free-space floor, checked every diskCheckEveryBytes. It
// does not embed the file: an embedded *os.File would lend it ReadFrom,
// through which io.Copy writes without asking Write, so every method is its
// own and its ReadFrom goes through Write.
type floorFile struct {
	file      *os.File
	floor     *mediaFloor
	dir       string
	unchecked int64
	// When set, told the time of every write: a download's progress.
	progress *atomic.Int64
}

func (f *floorFile) Read(p []byte) (int, error)                   { return f.file.Read(p) }
func (f *floorFile) ReadAt(p []byte, off int64) (int, error)      { return f.file.ReadAt(p, off) }
func (f *floorFile) Seek(offset int64, whence int) (int64, error) { return f.file.Seek(offset, whence) }
func (f *floorFile) Stat() (os.FileInfo, error)                   { return f.file.Stat() }
func (f *floorFile) Truncate(size int64) error                    { return f.file.Truncate(size) }

// room is asked before every diskCheckEveryBytes written.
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

// ReadFrom copies through Write, so io.Copy into this file is checked too.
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

// bootNonce names this boot in a temp's name: a pid is unique only within a boot.
var bootNonce = func() string {
	id := bootID()
	if id == "" {
		return "00000000"
	}
	sum := sha256.Sum256([]byte(id))
	return fmt.Sprintf("%x", sum[:4])
}()

// mediaTempPattern is the CreateTemp pattern for one message's media.
func mediaTempPattern(stem string) string {
	return fmt.Sprintf("%s%d-%s-%s-*%s", mediaTempPrefix, os.Getpid(), bootNonce, stem, mediaTempSuffix)
}

// mediaTempWriter is the pid and boot nonce a temp's name carries; ok is false for a name that carries none.
func mediaTempWriter(name string) (pid int, boot string, ok bool) {
	if !strings.HasPrefix(name, mediaTempPrefix) || !strings.HasSuffix(name, mediaTempSuffix) {
		return 0, "", false
	}
	parts := strings.SplitN(strings.TrimPrefix(name, mediaTempPrefix), "-", 3)
	if len(parts) < 3 || len(parts[1]) != 8 {
		return 0, "", false
	}
	pid, err := strconv.Atoi(parts[0])
	if err != nil || pid <= 0 {
		return 0, "", false
	}
	return pid, parts[1], true
}

// mediaTempPID is the pid a temp's name carries, or 0 when it carries none.
func mediaTempPID(name string) int {
	pid, _, _ := mediaTempWriter(name)
	return pid
}

// isMediaTemp says whether a name is a media temp, of this build or of the
// one before (`.audio-*.tmp`).
func isMediaTemp(name string) bool {
	return (strings.HasPrefix(name, mediaTempPrefix) || strings.HasPrefix(name, ".audio-")) && strings.HasSuffix(name, mediaTempSuffix)
}

func processAlive(pid int) bool {
	if pid <= 0 {
		return false
	}
	err := syscall.Kill(pid, 0)
	return err == nil || errors.Is(err, syscall.EPERM)
}

// sweepTemps removes the media temps a bridge that was killed left behind:
// one whose writer is gone (its pid dead, or of another boot), or an older
// build's past mediaTempMaxAge. A temp whose writer is alive in this boot
// stays, however long its download stalls. Operates only inside bridge-owned
// tagged media directories without following symlinks.
func (store *audioMediaStore) sweepTemps(now time.Time) {
	if store == nil {
		return
	}
	for _, each := range []*audioMediaStore{store, store.images, store.video} {
		if each == nil || len(each.relDir) == 0 {
			continue
		}
		root, err := openOwnedDirRoot(each.helperDir, each.relDir...)
		if err != nil {
			continue
		}
		names, err := readRootDirNames(root)
		if err == nil {
			for _, name := range names {
				if !isMediaTemp(name) {
					continue
				}
				info, err := root.Lstat(name)
				if err != nil || info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
					continue
				}
				if pid, boot, named := mediaTempWriter(name); named {
					if boot == bootNonce && (pid == os.Getpid() || processAlive(pid)) {
						continue
					}
				} else if now.Sub(info.ModTime()) < mediaTempMaxAge {
					continue
				}
				_ = removeBridgeOwned(each.helperDir, each.relDir, name)
			}
		}
		_ = root.Close()
	}
}

// sweepAllStartupTemps unconditionally removes every media temp file in the
// hand-over at bridge start, once the bridge holds the session lock and before
// any capture download begins. Only touches bridge-owned tagged directories
// and never follows symlinks.
func (store *audioMediaStore) sweepAllStartupTemps() {
	if store == nil {
		return
	}
	for _, each := range []*audioMediaStore{store, store.images, store.video} {
		if each == nil || len(each.relDir) == 0 {
			continue
		}
		root, err := openOwnedDirRoot(each.helperDir, each.relDir...)
		if err != nil {
			continue
		}
		names, err := readRootDirNames(root)
		_ = root.Close()
		if err != nil {
			continue
		}
		for _, name := range names {
			if isMediaTemp(name) {
				_ = removeBridgeOwned(each.helperDir, each.relDir, name)
			}
		}
	}
}

// sweepOrphanMedia removes completed bridge-generated media files inside
// bridge-owned tagged spool/media/* directories that are not referenced by any
// published batch file in spoolDir. Never follows symlinks or touches caller files.
func (store *audioMediaStore) sweepOrphanMedia(spoolDir string) {
	if store == nil || store.helperDir == "" {
		return
	}
	referenced := map[string]struct{}{}
	if spoolRoot, err := openHelperDirRoot(spoolDir); err == nil {
		if names, err := readRootDirNames(spoolRoot); err == nil {
			for _, name := range names {
				if !isPublishedBatchName(name) {
					continue
				}
				info, err := spoolRoot.Lstat(name)
				if err != nil || info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
					continue
				}
				raw, err := spoolRoot.ReadFile(name)
				if err != nil {
					continue
				}
				for _, line := range bytes.Split(raw, []byte("\n")) {
					trimmed := bytes.TrimSpace(line)
					if len(trimmed) == 0 {
						continue
					}
					var rec spoolRecord
					if json.Unmarshal(trimmed, &rec) == nil && rec.MediaPath != "" {
						referenced[filepath.ToSlash(filepath.Clean(rec.MediaPath))] = struct{}{}
					}
				}
			}
		}
		_ = spoolRoot.Close()
	}
	for _, each := range []*audioMediaStore{store, store.images, store.video} {
		if each == nil || len(each.relDir) == 0 {
			continue
		}
		root, err := openOwnedDirRoot(each.helperDir, each.relDir...)
		if err != nil {
			continue
		}
		names, err := readRootDirNames(root)
		_ = root.Close()
		if err != nil {
			continue
		}
		for _, name := range names {
			if !isBridgeMediaFileName(name) {
				continue
			}
			rel := filepath.ToSlash(filepath.Join(append(append([]string(nil), each.relDir...), name)...))
			if _, ok := referenced[rel]; !ok {
				_ = removeBridgeOwned(each.helperDir, each.relDir, name)
			}
		}
	}
}

// download streams one attachment into a temp and saves it under the
// message's name. It returns the saved path and its size; the temp is gone
// whatever happened. Below the free-space floor it returns errWaitingForDisk.
func (store *audioMediaStore) download(ctx context.Context, chatJID string, messageID string, mediaMime string, media whatsmeow.DownloadableMessage) (string, int64, error) {
	return store.downloadPath(ctx, chatJID, messageID, mediaMime, requestOf(media))
}

func (store *audioMediaStore) downloadPath(ctx context.Context, chatJID string, messageID string, mediaMime string, request mediaRequest) (string, int64, error) {
	if store.helperDir == "" || len(store.relDir) == 0 {
		return store.downloadStandalonePath(ctx, chatJID, messageID, mediaMime, request)
	}
	dirRoot, err := ensureOwnedDir(store.helperDir, store.relDir...)
	if err != nil {
		return "", 0, err
	}
	defer dirRoot.Close()
	if !hasOwnedDirTag(dirRoot) {
		return "", 0, errDirNotBridgeOwned
	}
	if !store.floor.hasRoom(store.dir) {
		return "", 0, errWaitingForDisk
	}
	stem := mediaFileStem(chatJID, messageID)
	suffix, err := randomTempSuffix()
	if err != nil {
		return "", 0, err
	}
	tmpName := fmt.Sprintf("%s%d-%s-%s-%s%s", mediaTempPrefix, os.Getpid(), bootNonce, stem, suffix, mediaTempSuffix)
	tmp, err := dirRoot.OpenFile(tmpName, os.O_RDWR|os.O_CREATE|os.O_EXCL|noFollowFlag, 0o600)
	if err != nil {
		return "", 0, err
	}
	defer func() {
		_ = removeBridgeOwned(store.helperDir, store.relDir, tmpName)
	}()
	if err := tmp.Chmod(0o600); err != nil {
		tmp.Close()
		return "", 0, err
	}
	file := &floorFile{file: tmp, floor: store.floor, dir: store.dir}
	if err := store.downloader.DownloadMediaWithPathToFile(ctx, request.directPath, request.encSHA256, request.fileSHA256, request.mediaKey, request.mediaType, "", false, file); err != nil {
		tmp.Close()
		return "", 0, err
	}
	info, err := tmp.Stat()
	if err != nil {
		tmp.Close()
		return "", 0, err
	}
	if err := tmp.Sync(); err != nil {
		tmp.Close()
		return "", 0, err
	}
	if err := tmp.Close(); err != nil {
		return "", 0, err
	}
	if store.onWrite != nil {
		store.onWrite("media_temp")
	}
	finalName, err := linkTempInRoot(dirRoot, tmpName, stem, extensionFromMime(mediaMime))
	if err != nil {
		return "", 0, err
	}
	rel := filepath.ToSlash(filepath.Join(append(append([]string(nil), store.relDir...), finalName)...))
	return rel, info.Size(), nil
}

// downloadStandalonePath serves standalone unit-test audioMediaStore values
// created with a direct dir and no helperDir, staging temps inside a tagged
// sibling .olympus-tmp directory and cleaning up through removeBridgeOwned.
func (store *audioMediaStore) downloadStandalonePath(ctx context.Context, chatJID string, messageID string, mediaMime string, request mediaRequest) (string, int64, error) {
	if err := os.MkdirAll(store.dir, 0o700); err != nil {
		return "", 0, err
	}
	if !store.floor.hasRoom(store.dir) {
		return "", 0, errWaitingForDisk
	}
	parentDir := filepath.Dir(store.dir)
	leafDir := filepath.Base(store.dir)
	parentRoot, err := openHelperDirRoot(parentDir)
	if err != nil {
		return "", 0, err
	}
	defer parentRoot.Close()
	tmpRoot, err := ensureOwnedDir(parentDir, bridgeTempDirName)
	if err != nil {
		return "", 0, err
	}
	defer tmpRoot.Close()
	stem := mediaFileStem(chatJID, messageID)
	suffix, err := randomTempSuffix()
	if err != nil {
		return "", 0, err
	}
	tmpName := fmt.Sprintf("%s%d-%s-%s-%s%s", mediaTempPrefix, os.Getpid(), bootNonce, stem, suffix, mediaTempSuffix)
	tmp, err := tmpRoot.OpenFile(tmpName, os.O_RDWR|os.O_CREATE|os.O_EXCL|noFollowFlag, 0o600)
	if err != nil {
		return "", 0, err
	}
	defer func() {
		_ = removeBridgeOwned(parentDir, []string{bridgeTempDirName}, tmpName)
		_ = removeBridgeOwned(parentDir, nil, bridgeTempDirName)
	}()
	if err := tmp.Chmod(0o600); err != nil {
		tmp.Close()
		return "", 0, err
	}
	file := &floorFile{file: tmp, floor: store.floor, dir: store.dir}
	if err := store.downloader.DownloadMediaWithPathToFile(ctx, request.directPath, request.encSHA256, request.fileSHA256, request.mediaKey, request.mediaType, "", false, file); err != nil {
		tmp.Close()
		return "", 0, err
	}
	info, err := tmp.Stat()
	if err != nil {
		tmp.Close()
		return "", 0, err
	}
	if err := tmp.Sync(); err != nil {
		tmp.Close()
		return "", 0, err
	}
	if err := tmp.Close(); err != nil {
		return "", 0, err
	}
	if store.onWrite != nil {
		store.onWrite("media_temp")
	}
	ext := extensionFromMime(mediaMime)
	srcRel := bridgeTempDirName + "/" + tmpName
	for attempt := 0; attempt < audioMediaNameAttempts; attempt++ {
		name := stem + ext
		if attempt > 0 {
			name = fmt.Sprintf("%s-%d%s", stem, attempt, ext)
		}
		dstRel := leafDir + "/" + name
		err := parentRoot.Link(srcRel, dstRel)
		if err == nil {
			return filepath.Join(store.dir, name), info.Size(), nil
		}
		if !errors.Is(err, os.ErrExist) {
			return "", 0, err
		}
		if sameRootFileContent(parentRoot, dstRel, srcRel) {
			return filepath.Join(store.dir, name), info.Size(), nil
		}
	}
	return "", 0, fmt.Errorf("no free media file name for %s", stem)
}

// linkTempInRoot gives a finished temp its final name inside dirRoot without
// overwriting an existing file or following symlinks.
func linkTempInRoot(dirRoot *os.Root, tmpName string, stem string, ext string) (string, error) {
	for attempt := 0; attempt < audioMediaNameAttempts; attempt++ {
		name := stem + ext
		if attempt > 0 {
			name = fmt.Sprintf("%s-%d%s", stem, attempt, ext)
		}
		err := dirRoot.Link(tmpName, name)
		if err == nil {
			return name, nil
		}
		if !errors.Is(err, os.ErrExist) {
			return "", err
		}
		if sameRootFileContent(dirRoot, name, tmpName) {
			return name, nil
		}
	}
	return "", fmt.Errorf("no free media file name for %s", stem)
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
