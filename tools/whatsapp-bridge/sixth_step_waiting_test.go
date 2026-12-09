//go:build darwin || linux

package main

import (
	"database/sql"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"

	"go.mau.fi/whatsmeow/types"
)

func TestSixthWaitingMediaReadsAtMostOnePagePerQuery(t *testing.T) {
	const page = 2
	const backlog = 3*page + 1
	approved := removalChat
	narrowed := types.NewJID("15550008888", types.DefaultUserServer)
	for _, operation := range []string{"add", "fetch", "prune", "unlink"} {
		t.Run(operation, func(t *testing.T) {
			state := filepath.Join(t.TempDir(), "helper")
			seedPairedSession(t, state)
			scope := approved.String() + "," + narrowed.String()
			t.Setenv(stateDirEnv, state)
			t.Setenv(allowedChatsEnv, scope)

			seed := sixthBridge(func(c *scriptedProviderClient) {
				for i := 0; i < backlog; i++ {
					chat := approved
					if i%2 == 0 {
						chat = narrowed
					}
					c.emit(doorAudioEvent(chat, fmt.Sprintf("waiting-%d", i), "/fixture/waiting", len(sixthVoice)))
				}
			}, 1)
			if err := run([]string{"--capture-approved"}, seed); err != nil {
				t.Fatal(err)
			}
			legacy := filepath.Join(state, "media-waiting.json")
			if _, err := os.Stat(legacy); !errors.Is(err, os.ErrNotExist) {
				t.Errorf("waiting backlog persisted as media-waiting.json: %v", err)
			}
			table, found := sixthFindWaitingTable(t, state, backlog)
			if !found {
				t.Error("waiting backlog is missing from a bridge-owned SQLite file beside session.db")
			}

			var provider *scriptedProviderClient
			free := uint64(1)
			if operation == "fetch" {
				free = testVolume
			}
			deps := sixthBridge(func(c *scriptedProviderClient) {
				provider = c
				c.defaultData = []byte(sixthVoice)
				if operation == "add" {
					c.emit(doorAudioEvent(approved, "extra", "/fixture/extra", len(sixthVoice)))
				}
			}, free)

			// The SQLite handle must report rows actually stepped per query.
			// Resolve the optional deps seam dynamically so this test also
			// compiles against the pre-SQLite bridge being audited.
			var mu sync.Mutex
			var reads []int
			hasCounter := sixthWaitingProbe(&deps, page, func(rows int) {
				mu.Lock()
				defer mu.Unlock()
				reads = append(reads, rows)
			})
			if operation == "prune" {
				t.Setenv(allowedChatsEnv, approved.String())
			}
			mode := "--capture-approved"
			if operation == "unlink" {
				mode = "--unlink"
			}
			if err := run([]string{mode}, deps); err != nil {
				t.Fatal(err)
			}
			switch operation {
			case "add":
				if !found || table.rows(t) != backlog+1 {
					t.Error("add did not persist the extra waiting entry")
				}
			case "fetch":
				if provider == nil || provider.downloadCount() != backlog {
					t.Error("fetch did not visit every waiting entry across the pages")
				}
			case "prune":
				if !found || table.rows(t) != backlog/2 {
					t.Error("prune did not preserve exactly the approved waiting entries")
				}
			case "unlink":
				if _, err := os.Stat(legacy); !errors.Is(err, os.ErrNotExist) {
					t.Errorf("unlink left a waiting JSON file: %v", err)
				}
				if found && table.rows(t) != 0 {
					t.Error("unlink left the waiting backlog")
				}
			}
			if !hasCounter {
				t.Error("waiting SQLite handle has no per-query row observation")
			}
			var total int
			for _, rows := range reads {
				total += rows
				if rows < 0 || rows > page {
					t.Errorf("%s read %d rows in one query, page size %d", operation, rows, page)
				}
			}
			if hasCounter && operation == "fetch" && total < backlog {
				t.Errorf("waiting handle counted only %d rows while fetching %d entries", total, backlog)
			}
		})
	}
}

// WaitingPageSize and WaitingRowsRead are test dependencies of run. The latter
// observes selected rows at the waiting handle, with zero-row queries allowed.
func sixthWaitingProbe(deps *bridgeDeps, page int, observe func(int)) bool {
	fields := reflect.ValueOf(deps).Elem()
	size := fields.FieldByName("WaitingPageSize")
	counter := fields.FieldByName("WaitingRowsRead")
	if !size.IsValid() || !counter.IsValid() {
		return false
	}
	size.SetInt(int64(page))
	counter.Set(reflect.ValueOf(observe))
	return true
}

type sixthWaitingTable struct {
	path, name string
}

// Locate the actual waiting table in the state root without assuming its
// filename or SQL schema. Subsequent checks query that same table.
func sixthFindWaitingTable(t *testing.T, state string, want int) (sixthWaitingTable, bool) {
	t.Helper()
	entries, err := os.ReadDir(state)
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range entries {
		if !entry.Type().IsRegular() || entry.Name() == "session.db" {
			continue
		}
		path := filepath.Join(state, entry.Name())
		file, err := os.Open(path)
		if err != nil {
			t.Fatal(err)
		}
		var header [16]byte
		_, err = file.Read(header[:])
		_ = file.Close()
		if err != nil || string(header[:]) != "SQLite format 3\x00" {
			continue
		}
		names := sixthSQLiteTables(t, path)
		for _, name := range names {
			table := sixthWaitingTable{path, name}
			if table.rows(t) == want {
				return table, true
			}
		}
	}
	return sixthWaitingTable{}, false
}

func sixthSQLiteTables(t *testing.T, path string) []string {
	t.Helper()
	db, err := sql.Open("sqlite3", path+"?mode=ro")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	tables, err := db.Query("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
	if err != nil {
		t.Fatal(err)
	}
	defer tables.Close()
	var names []string
	for tables.Next() {
		var table string
		if err := tables.Scan(&table); err != nil {
			t.Fatal(err)
		}
		names = append(names, table)
	}
	if err := tables.Err(); err != nil {
		t.Fatal(err)
	}
	return names
}

func (table sixthWaitingTable) rows(t *testing.T) int {
	t.Helper()
	if _, err := os.Stat(table.path); errors.Is(err, os.ErrNotExist) {
		return 0
	} else if err != nil {
		t.Fatal(err)
	}
	db, err := sql.Open("sqlite3", table.path+"?mode=ro")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	var count int
	quoted := `"` + strings.ReplaceAll(table.name, `"`, `""`) + `"`
	if err := db.QueryRow("SELECT count(*) FROM " + quoted).Scan(&count); err != nil {
		t.Fatal(err)
	}
	return count
}
