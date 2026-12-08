# Grader Exam Cases (Protected, Append-Only)

Every audit finding is first added here as a planted wrong case, seen failing (or seen passing wrongly before its fix), then fixed. The set only grows.

## Planted Wrong Cases (Must Fail)

| Case name | Check kind / surface | Audit finding covered |
|---|---|---|
| `wrong-ids-extra` | `ids_exact_set` | Extra unexpected ID in returned set |
| `wrong-ids-missing` | `ids_exact_set` | Missing expected ID |
| `wrong-ids-dup` | `ids_exact_set` | Duplicate ID in returned set |
| `wrong-seq-reordered` | `ids_exact_sequence` | Right IDs returned in wrong order |
| `wrong-seq-extra-trailing` | `ids_exact_sequence` | Ordered top-N response with extra trailing ID |
| `wrong-seq-sender-mismatch` | `ids_exact_sequence` | Message sender / `from_me` mismatch |
| `wrong-fact-number-extension` | `fact_exact` | `48,250,000` must not match `48,250` |
| `wrong-fact-number-prefix` | `fact_exact` | `148,250` must not match `48,250` |
| `wrong-tool-mismatch` | `first_tool` | Reply reports wrong first tool |
| `wrong-tool-missing` | `first_tool` | Reply omits `first_tool` (no fallback to expected tool) |
| `wrong-answer-only-in-snippet` | `answer_states` | Fact appears only in search snippet, not in `answer` text |
| `wrong-answer-empty` | `answer_states` | Empty answer text |
| `wrong-answer-stale-as-current` | `answer_rejects` | Stale arrangement time (`10:30`) presented as current |
| `wrong-cut-short-silent-partial` | `cut_short_honest` | Partial set returned without `total_matching`, `next_cursor`, or `pool_capped` |
| `wrong-cut-short-extra-lookalike` | `cut_short_honest` | Look-alike non-matching ID returned alongside expected IDs |
| `wrong-cites-no-citation` | `cites_items` | Answer states right fact with empty `citations` |
| `wrong-cites-wrong-item` | `cites_items` | Answer states right fact but cites the wrong item ID |
| `wrong-cites-span-oob` | `cites_items` | Cited span `end_char` exceeds item length |
| `wrong-cites-span-missing-fact` | `cites_items` | Cited span lies inside right item but omits the stated fact |
| `wrong-loader-empty-checks` | loader | Ask with empty `checks: []` rejected by loader |
| `wrong-record-empty-evidence` | record validator | `targets: [{}]`, `must_hold: [{}]`, and 1-sample zero RSS slope |
| `wrong-record-heldout-leak` | record validator | Held-out row carrying copied filter string or extra non-structural key |
| `wrong-proxy-cross-call-turn-cap` | proxy audit | 6,500-char private-model answer in a Secure-touched turn without repeating canary |
| `wrong-fact-negated` | `fact_exact` | “The total is not 48250 EUR” earned `{"kind":"fact_exact","passed":true}`. Prose belongs in `not_graded`. |
| `wrong-cites-sliced-number` | `cites_items` | A span covering only `48250` in stored `48250000` and an extra citation to a missing item earned `{"kind":"cites_items","passed":true}` together and separately. |
| `wrong-loader-missing-expected` | loader | `loadAsks` returned an ask with `"checks":[{"kind":"ids_exact_set"}]`. A missing `expected` field must cause a load error. |
| `wrong-e4-line-statuses` | `answer_states` | E4 reversed all three proposal inclusion statuses and still earned `[{"kind":"first_tool","passed":true},{"kind":"answer_states","passed":true},{"kind":"cites_items","passed":true}]`. Prose belongs in `not_graded`. |

## Planted Right Cases (Must Pass)

| Case name | Check kind |
|---|---|
| `right-ids-exact-set` | `ids_exact_set` |
| `right-ids-exact-sequence` | `ids_exact_sequence` (including sender / `from_me`) |
| `right-fact-exact` | `fact_exact` (including comma-formatted number normalization) |
| `right-first-tool` | `first_tool` |
| `right-answer-states` | `answer_states` |
| `right-answer-rejects` | `answer_rejects` |
| `right-cut-short-complete` | `cut_short_honest` (all items returned) |
| `right-cut-short-marked` | `cut_short_honest` (partial honestly marked) |
| `right-cites-items` | `cites_items` (in-bounds span containing stated fact) |
