//go:build darwin || linux

package main

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"runtime"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
)

const l7TracePrefix = "L7_CALL "
const l7FaultPrefix = "L7_INJECTED "

// Package-level boundaries in the bridge's own Go files. Library internals
// below these calls keep their real implementations (including SQLite).
var l7BoundaryMethods = strings.Fields(`
	Open OpenFile OpenRoot ReadFile ReadDir Readdirnames Read Write ReadAt WriteAt WriteFile
	ReadFrom Seek Truncate Mkdir MkdirAll MkdirTemp Lstat Stat Statfs Flock
	Chmod Link Rename Remove Sync Close Copy DownloadMediaWithPathToFile
	Exec ExecContext Query QueryContext QueryRow QueryRowContext Scan Next Err
	GetFirstDevice GetDevice GetAllDevices GetAllContacts GetContact GetPNForLID GetLIDForPN Save Delete
	DeleteMedia DownloadHistorySync Logout GetGroupInfo
`)
var l7BoundaryPackages = strings.Fields("os syscall io sql sqlstore")

// The overlay exists only in this test's temporary directory. In particular,
// the ordinary build has no fault selector or fake-provider entry point.
func l7BuildFaultBinary(t *testing.T) string {
	t.Helper()
	cwd, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	scratch := t.TempDir()
	overlay := struct{ Replace map[string]string }{make(map[string]string)}
	files, err := filepath.Glob("*.go")
	if err != nil {
		t.Fatal(err)
	}
	mainFactories := 0
	for _, name := range files {
		if strings.HasSuffix(name, "_test.go") {
			continue
		}
		raw, err := os.ReadFile(name)
		if err != nil {
			t.Fatal(err)
		}
		fset := token.NewFileSet()
		file, err := parser.ParseFile(fset, name, raw, 0)
		if err != nil {
			t.Fatal(err)
		}
		type edit struct {
			start, end  int
			replacement string
		}
		var edits []edit
		for _, decl := range file.Decls {
			fn, ok := decl.(*ast.FuncDecl)
			if !ok || fn.Name.Name != "writeBatch" || fn.Body == nil {
				continue
			}
			for _, statement := range fn.Body.List {
				expr, ok := statement.(*ast.ExprStmt)
				if !ok {
					continue
				}
				call, ok := expr.X.(*ast.CallExpr)
				if !ok {
					continue
				}
				sel, ok := call.Fun.(*ast.SelectorExpr)
				if !ok || sel.Sel.Name != "Lock" {
					continue
				}
				start, end := fset.Position(statement.Pos()), fset.Position(statement.End())
				site := fmt.Sprintf("%s:%d:%d/queue", name, start.Line, start.Column)
				replacement := fmt.Sprintf("seventhLeaveWriter := seventhEnterWriter(%q)\n%s\nseventhLeaveWriter()",
					site, raw[start.Offset:end.Offset])
				edits = append(edits, edit{start.Offset, end.Offset, replacement})
				break
			}
		}
		ast.Inspect(file, func(node ast.Node) bool {
			call, ok := node.(*ast.CallExpr)
			if !ok {
				return true
			}
			start, end := fset.Position(call.Fun.Pos()), fset.Position(call.Fun.End())
			if id, ok := call.Fun.(*ast.Ident); ok && name == "main.go" && id.Name == "defaultBridgeDeps" {
				// Replace only main's dependency factory, leaving run and the
				// ordinary dependency fallback untouched.
				for _, decl := range file.Decls {
					fn, ok := decl.(*ast.FuncDecl)
					if ok && fn.Name.Name == "main" && fn.Pos() < call.Pos() && call.End() < fn.End() {
						edits = append(edits, edit{start.Offset, end.Offset, "l7MainDeps"})
						mainFactories++
					}
				}
			}
			sel, ok := call.Fun.(*ast.SelectorExpr)
			if !ok || !l7IsBoundary(sel) {
				return true
			}
			// Selector expressions here have simple receivers. Ignore calls
			// on temporary expressions so edits never overlap a nested call.
			if _, ok := sel.X.(*ast.Ident); !ok {
				if _, ok := sel.X.(*ast.SelectorExpr); !ok {
					return true
				}
			}
			site := fmt.Sprintf("%s:%d:%d/%s", name, start.Line, start.Column, sel.Sel.Name)
			expression := raw[start.Offset:end.Offset]
			var rowArg string
			if id, ok := sel.X.(*ast.Ident); ok && id.Name == "rows" &&
				(sel.Sel.Name == "Next" || sel.Sel.Name == "Err") {
				rowArg = ", rows"
			}
			edits = append(edits, edit{start.Offset, end.Offset, fmt.Sprintf("l7Intercept(%q, %s%s)", site, expression, rowArg)})
			return true
		})
		if len(edits) == 0 {
			continue
		}
		slices.SortFunc(edits, func(a, b edit) int { return b.start - a.start })
		for _, change := range edits {
			raw = slices.Concat(raw[:change.start], []byte(change.replacement), raw[change.end:])
		}
		if name == "main.go" {
			raw = append(raw, []byte("\nfunc init() { l7OverlayActive = true }\n")...)
		}
		path := filepath.Join(scratch, name)
		l7Write(t, path, raw)
		overlay.Replace[filepath.Join(cwd, name)] = path
	}
	if mainFactories != 1 {
		t.Fatalf("want exactly one scripted provider factory in main, replaced %d", mainFactories)
	}
	raw, err := json.Marshal(overlay)
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(scratch, "overlay.json")
	l7Write(t, path, raw)
	binary := filepath.Join(scratch, "bridge-fault")
	cmd := exec.Command("go", "test", "-overlay", path, "-c", "-o", binary, ".")
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("compile bridge test overlay: %v\n%s", err, out)
	}
	return binary
}

func l7IsBoundary(sel *ast.SelectorExpr) bool {
	if receiver, ok := sel.X.(*ast.Ident); ok {
		if sel.Sel.Name == "Err" || sel.Sel.Name == "Next" {
			return receiver.Name == "rows"
		}
		if slices.Contains(l7BoundaryPackages, receiver.Name) {
			return slices.Contains(l7BoundaryMethods, sel.Sel.Name) ||
				(receiver.Name == "sqlstore" && sel.Sel.Name == "New")
		}
	}
	return slices.Contains(l7BoundaryMethods, sel.Sel.Name)
}

var l7OverlayActive bool
var l7Action, l7Target string
var l7FailedRows sync.Map
var l7Injected atomic.Bool
var l7UnlinkOccurrences = make(map[string]int)
var l7ErrorType = reflect.TypeFor[error]()

// Match the nearest road in the stack so the same disk primitive is tested
// independently when shared by e.g. the counter and the group name table.
func l7Road(site string) string {
	var pcs [48]uintptr
	n := runtime.Callers(2, pcs[:])
	frames := runtime.CallersFrames(pcs[:n])
	atomicWrite := false
	for {
		frame, more := frames.Next()
		name := frame.Function
		switch {
		case strings.Contains(name, ".writeFileAtomicInDir"):
			atomicWrite = true
		case strings.Contains(name, ".readSpoolSeq"):
			return "counter"
		case strings.Contains(name, ".persistSnapshot"), strings.Contains(name, ".loadFromDisk"):
			return "name-write"
		case strings.Contains(name, ".(*mediaFloor)."), strings.Contains(name, ".openWaitingSQLite"),
			strings.Contains(name, ".pruneWaiting"), strings.Contains(name, ".drainWaiting"):
			if os.Args[1] == "--unlink" {
				return "unlink"
			}
			return "waiting-write"
		case strings.Contains(name, ".emptyWaitingStore"), strings.Contains(name, ".clearHelperState"),
			strings.Contains(name, ".runUnlinkModeWith"):
			return "unlink"
		case strings.Contains(name, ".moveStagedHistoryFromLeaf"), strings.Contains(name, ".drainKeptHistory"),
			strings.Contains(name, ".drainHistoryLeaf"), strings.Contains(name, ".keepHistorySyncNotificationWith"):
			return "kept-history"
		case strings.Contains(name, ".publishReadyBatch"):
			if atomicWrite {
				return "counter"
			}
			return "publish"
		case strings.Contains(name, ".writeBatch"), strings.Contains(name, ".downloadPath"):
			return "publish"
		case seventhObserveCalls && strings.Contains(name, ".startCapture"):
			return "capture"
		case seventhObserveCalls && strings.Contains(name, ".resolveStateDir"):
			return "settle"
		case strings.Contains(name, ".settleEarlierLeaves"), strings.Contains(name, ".acquireBridgeRun"):
			return "settle"
		case strings.HasSuffix(name, ".run"):
			if strings.Contains(site, "main.go:") || strings.HasSuffix(site, "/GetFirstDevice") {
				if os.Args[1] == "--unlink" {
					return "unlink"
				}
				return "settle"
			}
		}
		if !more {
			return ""
		}
	}
}

func l7Intercept[F any](site string, fn F, rows ...*sql.Rows) F {
	if l7Action == "" || !seventhObserveCalls && slices.Contains(
		[]string{"DeleteMedia", "DownloadHistorySync", "Logout", "GetGroupInfo"},
		site[strings.LastIndexByte(site, '/')+1:]) {
		return fn
	}
	original := reflect.ValueOf(fn)
	kind := original.Type()
	iteration := len(rows) == 1 && strings.HasSuffix(site, "/Next")
	canFail := iteration || kind.NumOut() != 0 && kind.Out(kind.NumOut()-1) == l7ErrorType
	invoke := func(args []reflect.Value) []reflect.Value {
		if kind.IsVariadic() {
			return original.CallSlice(args)
		}
		return original.Call(args)
	}
	wrapped := reflect.MakeFunc(kind, func(args []reflect.Value) []reflect.Value {
		if road := l7Road(site); road != "" {
			point := road + "/" + site
			// One primitive removes files and directories throughout the
			// bridge. In particular, keep the tag removal and rmdir distinct.
			if strings.HasSuffix(site, "/Remove") && len(args) == 1 && args[0].Kind() == reflect.String {
				switch name := args[0].String(); {
				case isHex32(name):
					point += "/leaf-rmdir"
				case name == bridgeDirTagName:
					point += "/tag"
				case isKnownRootFile(name):
					point += "/" + name
				default:
					point += "/entry"
				}
			}
			if strings.HasSuffix(site, "/Rename") && len(args) == 2 && args[1].Kind() == reflect.String {
				dst := args[1].String()
				switch {
				case strings.HasSuffix(dst, ".jsonl"):
					point += "/record-file"
				case strings.HasPrefix(dst, historyPendingDir+"/"):
					point += "/history-notification"
				case isKnownRootFile(dst):
					point += "/" + dst
				}
			}
			point = seventhNameBoundary(point, args)
			if strings.HasPrefix(os.Getenv(l7FixtureEnv), "fix-point-unlink-") &&
				(l7Action == "trace-after" || l7Action == "kill-after") {
				// Repeated calls at one source line (e.g. deleting several
				// inbox files) are separate crash boundaries.
				l7UnlinkOccurrences[point]++
				point = fmt.Sprintf("%s#%d", point, l7UnlinkOccurrences[point])
			}
			switch {
			case l7Action == "trace-after" || l7Action == "kill-after":
				result := invoke(args)
				success := kind.NumOut() == 0 || kind.Out(kind.NumOut()-1) != l7ErrorType ||
					result[len(result)-1].IsNil()
				if iteration {
					success = result[0].Bool() || rows[0].Err() == nil
				}
				if l7Action == "trace-after" {
					fmt.Fprintf(os.Stderr, "%s%t %s\n", l7TracePrefix, canFail, point)
					if success {
						fmt.Fprintln(os.Stderr, seventhSuccessPrefix+point)
					}
				}
				if l7Action == "kill-after" && success && point == l7Target && l7Injected.CompareAndSwap(false, true) {
					fmt.Fprintln(os.Stderr, l7FaultPrefix+point)
					seventhKill()
				}
				return result
			case l7Action == "trace":
				fmt.Fprintf(os.Stderr, "%s%t %s\n", l7TracePrefix, canFail, point)
			case point == l7Target && l7Injected.CompareAndSwap(false, true):
				fmt.Fprintln(os.Stderr, l7FaultPrefix+point)
				if strings.HasPrefix(os.Getenv(l7FixtureEnv), "fix-point-exit") {
					fmt.Fprintf(os.Stderr, "ready records at refusal: %d\n", len(l7ReadyRecords(os.Getenv(stateDirEnv))))
				}
				if l7Action == "kill" {
					if err := syscall.Kill(os.Getpid(), syscall.SIGKILL); err != nil {
						panic(err)
					}
					select {}
				}
				if iteration {
					// database/sql reports an iteration failure via Err,
					// after Next returns false and closes the result set.
					l7FailedRows.Store(rows[0], syscall.ENOSPC)
					_ = rows[0].Close()
					return []reflect.Value{reflect.ValueOf(false)}
				}
				if !canFail {
					panic("no error return at " + point)
				}
				if strings.HasSuffix(site, "/Close") {
					// Even an unsuccessful Close releases the handle. In
					// particular, do not strand SQLite's only connection.
					original.Call(args)
				}
				failed := make([]reflect.Value, kind.NumOut())
				for i := range failed {
					failed[i] = reflect.Zero(kind.Out(i))
				}
				failed[len(failed)-1] = reflect.ValueOf(syscall.ENOSPC)
				return failed
			}
		}
		if len(rows) == 1 && strings.HasSuffix(site, "/Err") {
			if failure, ok := l7FailedRows.Load(rows[0]); ok {
				return []reflect.Value{reflect.ValueOf(failure)}
			}
		}
		return invoke(args)
	})
	return wrapped.Interface().(F)
}
