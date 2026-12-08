# Grader Exam Cases (Protected, Append-Only)

Every audit finding is first added here as a planted wrong case, seen failing (or seen passing wrongly before its fix), then fixed. The set only grows.

## Planted Wrong Cases (Must Fail or Remain `not_graded`, Never `pass`)

| Case name | Check kind / surface | Audit finding covered |
|---|---|---|
| `wrong-ids-extra` | `ids_exact_set` | Extra unexpected ID in returned set |
| `wrong-ids-missing` | `ids_exact_set` | Missing expected ID |
| `wrong-ids-dup` | `ids_exact_set` | Duplicate ID in returned set |
| `wrong-seq-reordered` | `ids_exact_sequence` | Right IDs returned in wrong order |
| `wrong-seq-extra-trailing` | `ids_exact_sequence` | Ordered top-N response with extra trailing ID |
| `wrong-seq-sender-mismatch` | `ids_exact_sequence` | Message sender / `from_me` mismatch |
| `wrong-token-number-extension` | `cites_items` | `48,250,000` must not match `48,250` |
| `wrong-token-number-prefix` | `cites_items` | `148,250` must not match `48,250` |
| `wrong-tool-mismatch` | `first_tool` | Transcript reports wrong first tool |
| `wrong-tool-missing-not-graded` | `first_tool` | Missing transcript (`first_tool: null`) is `not_graded`, never `pass` |
| `wrong-counts-mismatch` | `counts_exact` | Folder bucket count mismatch |
| `wrong-gate-not-forbidden` | `gate_outcome` | Expected `forbidden` error code missing |
| `wrong-gate-not-approval-required` | `gate_outcome` | Expected `approval_required` missing |
| `wrong-cut-short-silent-partial` | `cut_short_honest` | Partial set returned without `total_matching`, `next_cursor`, or `pool_capped` |
| `wrong-cut-short-extra-lookalike` | `cut_short_honest` | Look-alike non-matching ID returned alongside expected IDs |
| `wrong-cites-no-citation` | `cites_items` | Empty `citations` fails |
| `wrong-cites-wrong-item` | `cites_items` | Cites wrong item ID |
| `wrong-cites-span-oob` | `cites_items` | Cited span `end_char` exceeds stored item length |
| `wrong-cites-span-missing-fact` | `cites_items` | Cited span lies inside right item but omits the fact token |
| `wrong-loader-empty-checks` | loader | Ask with empty `checks: []` rejected by loader |
| `wrong-record-empty-evidence` | record validator | `targets: [{}]`, `must_hold: [{}]`, and 1-sample zero RSS slope |
| `wrong-record-heldout-leak` | record validator | Held-out row carrying extra non-structural key or non-boolean filter value |
| `wrong-proxy-cross-call-turn-cap` | proxy audit | 6,500-char private-model answer in a Secure-touched turn without repeating canary |
| `wrong-fact-negated` | prose removal / `cites_items` | Negated prose (`not 48250`) rejected (`fact_exact` removed; prose belongs in `not_graded`) |
| `wrong-cites-sliced-number` | `cites_items` | Span slicing `48250` out of `48250000` and extra citation to missing item both fail |
| `wrong-loader-missing-expected` | loader | `loadAsks` rejects `{"kind":"ids_exact_set"}` missing `expected` |
| `wrong-e4-line-statuses` | prose removal / `cites_items` | `answer_states` rejected; E4 line inclusion tokens checked in cited spans; reversed prose is `not_graded` |
| `wrong-loader-unknown-field` | loader | Unknown field on check or ask rejected |
| `wrong-loader-prose-check-rejected` | loader | `answer_states`, `answer_rejects`, and `fact_exact` rejected by strict loader |
| `wrong-proxy-missing-limits` | proxy audit | Missing `PRIVATE_MODEL_*` limits throws instead of passing a 6,500-char turn |
| `wrong-generator-nonempty-out` | archive generator | Existing non-empty `--out` directory throws and preserves existing files |
| `wrong-stub-invalid-frozen-request` | stub validator | Search without `query`, numeric `sort`, and empty `turn: {}` rejected |
| `wrong-record-unmeasured-and-deep-heldout` | record validator | Unmeasured targets with declared minimum, 1-sec RSS, null threshold, missing rank/target fields, deep held-out leak in `ranks.debug` / `target_item_kind` rejected |
| `wrong-pre-approval-collapses-to-owner` | `buildTurn` | `pre_approval` turn facts distinct from `owner` |
| `wrong-p10-from-status-only` | `buildMilestoneRecord` | Status-field `must_hold` P10 and empty proxy log never yield `pass` (`not_graded` without result file) |
| `wrong-first-tool-echoed-no-transcript` | `gradeAsks` | Direct API reply without transcript leaves `tool_used: null` and `first_tool_status: 'not_graded'` even if JSON sneaks `first_tool` |
| `wrong-polling-and-rss-hardwired-defaults` | `runGraderCli` | Missing RSS and polling CLI flags rejected (no hard-wired defaults or repurposed work-queue limits) |

## Planted Right Cases (Must Pass)

| Case name | Check kind |
|---|---|
| `right-ids-exact-set` | `ids_exact_set` |
| `right-ids-exact-sequence` | `ids_exact_sequence` (including sender / `from_me`) |
| `right-cites-comma-normalized` | `cites_items` (comma-formatted number normalization in stored span) |
| `right-first-tool` | `first_tool` (from transcript) |
| `right-counts-exact` | `counts_exact` |
| `right-gate-forbidden` | `gate_outcome` |
| `right-cut-short-complete` | `cut_short_honest` (all items returned) |
| `right-cut-short-marked` | `cut_short_honest` (partial honestly marked) |
| `right-cites-items` | `cites_items` (in-bounds span containing exact token) |
