package main

import (
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

func seventhReadme(t *testing.T) string {
	t.Helper()
	raw, err := os.ReadFile("README.md")
	if err != nil {
		t.Fatal(err)
	}
	return strings.ToLower(string(raw))
}

func seventhDocumentedTogether(text, subject, disposition string) bool {
	for _, block := range regexp.MustCompile(`\n\s*\n`).Split(text, -1) {
		// Permit prose, bullet lists, and individual table rows.
		for _, entry := range regexp.MustCompile(`\n\s*(?:[-*] |\|)`).Split(block, -1) {
			if regexp.MustCompile(subject).MatchString(entry) && regexp.MustCompile(disposition).MatchString(entry) {
				return true
			}
		}
		if !strings.Contains(block, "\n|") && regexp.MustCompile(subject).MatchString(block) &&
			regexp.MustCompile(disposition).MatchString(block) {
			return true
		}
	}
	return false
}

func TestL7SeventhREADMEClassifiesCallsByDisposition(t *testing.T) {
	doc := seventhReadme(t)
	for _, rule := range []struct{ kind, subject, disposition string }{
		{"read, stat and decode", `\b(stat|read|decod)`, `(stop|abort|preserv|leave|retain|fail)`},
		{"database query and row iteration", `(database|sql|quer|rows?|iteration)`, `(stop|abort|preserv|leave|retain|fail)`},
		{"disk mutations and sync", `(sync|rename|link|unlink|remov|mkdir)`, `(stop|abort|preserv|leave|retain|fail)`},
		{"lookup and unknown scope", `(lookup|scope)`, `(not known|unknown)`},
		{"write-only receipts", `(receipt|heartbeat|readiness|pairing status|qr)`, `(continue|next receipt|report|count)`},
		{"refetchable provider facts", `(group names?|community marks?)`, `(continue|refetch|ask again|next receipt)`},
	} {
		if !seventhDocumentedTogether(doc, rule.subject, rule.disposition) {
			t.Errorf("README is missing an error disposition for %s", rule.kind)
		}
	}
	if !strings.Contains(doc, "errcheck") || !regexp.MustCompile(`(enospc|error|fail).{0,80}(absent|empty|unknown)`).MatchString(doc) {
		t.Error("README lacks the error classification and its absence rule")
	}
}

func TestL7SeventhREADMEAccountsForDurableStateAndRetirement(t *testing.T) {
	doc := seventhReadme(t)
	for _, rule := range []struct{ item, owner string }{
		{`bridge\.lock`, `(inode|permanent|keep|never remov|never unlink)`},
		{`session\.db`, `(unlink|logout|session ends)`},
		{`(journal|wal|shm|sidecars)`, `(unlink|logout|session ends)`},
		{`media-waiting\.db|waiting (row|media)`, `(completion|ready).*(row|sequence|revision)|row.*(completion|ready)`},
		{`kept (history|notification)|history-pending`, `(completion|ready|week|expiry)`},
		{`provider('s)? (blob|copy|history)`, `(delet|expiry|expire)`},
		{`group-names\.json|name snapshot`, `(unlink|no linked|session ends|unlinked)`},
		{`spool-seq|high.water`, `(preserv|keep|leave|never reset|never remov|outlive)`},
		{`capture-status\.json|heartbeat`, `(replac|overwrite|unlink|receipt)`},
		{`pairing-status\.json|pairing status`, `(replac|overwrite|unlink|receipt)`},
		{`native-service-readiness\.json|readiness receipt`, `(replac|overwrite|unlink|receipt)`},
		{`qr\.png|qr picture`, `(replac|overwrite|unlink|remov)`},
		{`\.tmp|run leaf`, `(settle|rmdir|discard|remov)`},
		{`(ownership|directory|leaf) tag`, `(rmdir|settle|remov|finish)`},
		{`building|atomic staging`, `(settle|discard|promot|remov)`},
		{`ready (batch|directory)|completion file`, `(publish|settle|retir|remov)`},
		{`(published|hand-over).*(records?|jsonl)|records\.jsonl`, `(connector|sync).*(emit|remov|tak)`},
		{`(attachment|media) (file|path)`, `(connector|sync|emit)`},
	} {
		if !seventhDocumentedTogether(doc, rule.item, rule.owner) {
			t.Errorf("README lacks the retirement owner or lifetime for %s", rule.item)
		}
	}
	for _, intentional := range []string{
		`live (message|record).*memory`, `between.*media links`, `(repeat|replay).*(emit|record file)`, `(sdk|library).*(pairing|pair).*(write|store)|(sdk|library).*(write|store).*(pairing|pair)`,
	} {
		if !regexp.MustCompile(intentional).MatchString(strings.Join(strings.Fields(doc), " ")) {
			t.Errorf("README is missing an intentional recovery boundary matching %s", intentional)
		}
	}
}

func TestL7SeventhErrcheckIsPinnedWithNarrowReadCloseAllowance(t *testing.T) {
	// Read executable/config files in the lane and its normal check entry
	// points. README examples and the test source cannot satisfy this check.
	var command, allowance bool
	for _, root := range []string{".", "../../.github", "../../scripts", "../../config"} {
		_ = filepath.WalkDir(root, func(path string, entry os.DirEntry, err error) error {
			if err != nil {
				return nil
			}
			if entry.IsDir() {
				if path != root && root == "." && entry.Name() != "scripts" && entry.Name() != "config" {
					return filepath.SkipDir
				}
				return nil
			}
			if strings.HasSuffix(path, "_test.go") || strings.HasSuffix(path, ".md") {
				return nil
			}
			raw, err := os.ReadFile(path)
			if err != nil || len(raw) > 1<<20 || !strings.Contains(strings.ToLower(path+" "+string(raw)), "errcheck") {
				return nil
			}
			body := string(raw)
			if strings.Contains(body, "-blank") && strings.Contains(body, "-ignoretests") &&
				regexp.MustCompile(`errcheck@v\d+\.\d+\.\d+`).MatchString(body) {
				command = true
			}
			if strings.Contains(strings.ToLower(filepath.Base(path)), "errcheck") &&
				regexp.MustCompile(`(?i)(read.only|read handle|read descriptor|read rows)`).MatchString(body) &&
				!regexp.MustCompile(`(?m)^\s*(?:\(.*\)|[^\s]+)?\.?Close\s*$`).MatchString(body) {
				var sites int
				for _, line := range strings.Split(body, "\n") {
					clean := strings.TrimSpace(line)
					if clean != "" && !strings.HasPrefix(clean, "#") && !strings.HasPrefix(clean, "//") {
						sites++
					}
				}
				allowance = sites > 0 && sites <= 4
			}
			return nil
		})
	}
	if !command {
		t.Error("lane checks lack a pinned errcheck -blank -ignoretests command")
	}
	if !allowance {
		t.Error("checker lacks a short written read-only close allowance without a general Close exception")
	}
}
