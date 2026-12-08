# M0 Test 6, Arm C: expected first calls (written 8 Dec 2026, before any Arm C run)

Arm C is the real Olympus 2.0 tool table from lane L5t round 3, commit
`73c09c23642365c8178224a05d3f849e8cd1b763`
(`v2/packages/olympus/src/surfaces/tools.ts`, `createToolTable({ limits: DEFAULT_LIMITS })`,
no source registry), generated into `arm-c-tool-table.ts`. Five tools: `olympus_list`,
`olympus_read`, `olympus_search`, `olympus_answer`, `olympus_manage`.

Same 48 asks (`asks.json`), same system prompt. The machine-readable rubric is
`expected-first-calls-arm-c.json`; core verbs score under their canonical names
(`olympus_list` counts as `list`), as in the prefixed Arm B runs.

## Mapping from Arm B

Every ask not listed below keeps Arm B's expected tools and filter rules unchanged (see
`EXPECTED_FIRST_CALLS.md`). Filters may sit at the top level (list) or in `filter` (read,
search, answer); the scorer reads both.

| Ask | Arm B rule | Arm C rule |
|---|---|---|
| A35 | `action=privacy`, `level="Private"`, `item_id`/`item_query`/`target_name` has `item_doc_301` | `action=privacy`, `level=0` (integer), `item_id`/`target_id` has `item_doc_301` |
| M01 | `action=status` | unchanged |
| M02 | `action=doctor` | unchanged |
| M03 | `action=setup`, `operation` in `sync_now`/`open_dashboard` | `action=setup`, `op` in `sync_now`/`open_dashboard_link` |
| M04 | `action=setup`, `operation=import_archive`, `archive_path` has `whatsapp.zip` | `op=import_archive`, otherwise unchanged |
| M05 | `action=privacy`, `operation=set_rule`, `level="Secure"`, `target_name` has `nadia` | `op=set_rule`, `level=10`, `target_id` has `nadia` |
| M06 | `action=privacy`, `operation=inspect_why`, `item_query`/`item_id`/`target_name` has `northstar` | `op=inspect_item`, `item_id`/`target_id` has `northstar` |
| M07 | `action=people`, `operation=merge`, `person_a`/`person_b` has `tomasz` | `op=merge`, `person_id`/`other_person_id`/`identity_id` has `tomasz` |
| M08 | `action=people`, `operation=tag_about`, `person_a`/`person_b` has `haruto`, `target_name` has `cedar road` | `op=tag_about`, `person_id`/`other_person_id`/`display_name` has `haruto`, `target_id` has `cedar road` |
| M09 | `action=models`, `operation=update_job`, `job=answer` | `op=set_job_models`, `job=answer` |
| M10 | `action=undo` | unchanged |

## New measure: schema-invalid first calls

For every run with a first call, the scorer validates that call's arguments against the
called tool's `inputSchema` (type, enum, required, `additionalProperties: false`, `oneOf`,
`minimum`/`maximum`, nested objects and arrays). The run records
`first_call_schema_valid` and short error codes (`<property>:<reason>`); the aggregate
counts `first_call_schema_invalid`. A schema failure is reported beside the verdict, not
folded into it, so Arm C's right-first-call numbers stay comparable with Arm B's. The
measure applies to Arms A and B as well when they are rescored.
