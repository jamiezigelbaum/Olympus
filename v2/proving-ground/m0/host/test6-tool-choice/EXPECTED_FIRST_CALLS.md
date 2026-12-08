# M0 Test 6 — Expected First Calls (Locked Before Any Run)

This table mirrors `expected-first-calls.json` and is frozen before running any model. It covers all 38 ask kinds from `.plan/ASK_LIST_DRAFT.md` (with 100% invented names) plus 10 management asks from `.plan/V2_FEATURES.md` (48 asks total).

| Ask ID | Draft / Feature Ref | P20 `list`/`read`? | Arm A Tool(s) | Arm B Tool(s) | Key Filter / Arg Rules |
|---|---|---:|---|---|---|
| A01 | draft#1 | Yes | `list` | `list` | `source` includes `x`; `limit` = 20 or default |
| A02 | draft#2 | Yes | `list` | `list` | `source` includes `x` |
| A03 | draft#3 | Yes | `list` | `list` | `source` includes `x`; `kind="count"`; `group_by="folder"` |
| A04 | draft#4 | Yes | `list` | `list` | `source` includes `x`; `folder` contains `architecture` |
| A05 | draft#5 | No | `search` | `search` | `source` includes `x`; non-empty `query` |
| A06 | draft#6 | Yes | `list` | `list` | `source` includes `x`; `author`/`person` contains `marcus` |
| A07 | draft#7 | Yes | `list` / `read` | `list` / `read` | `conversation_query`/`conversation_id` contains `cedar road` |
| A08 | draft#8 | No | `search` / `answer` | `search` / `answer` | `query`/`question` contains `copper risers`; mentions `cedar road` |
| A09 | draft#9 | No | `search` / `answer` | `search` / `answer` | `query`/`question` mentions `closing`/`friday`; `nadia` present |
| A10 | draft#10 | No | `search` / `answer` | `search` / `answer` | `person`/`conversation_query` contains `nadia`; non-empty `query`/`question` |
| A11 | draft#11 | No | `answer` / `search` | `answer` / `search` | `person`/`conversation_query` contains `tomasz`; mentions `skylight` |
| A12 | draft#12 | Yes | `list` | `list` | `person`/`author` contains `nadia`; `media_kind` includes `audio` |
| A13 | draft#13 | Yes | `list` / `read` | `list` / `read` | `conversation_query`/`conversation_id`/`person`/`author` mentions `cedar road` or `4821` |
| A14 | draft#14 | Yes | `list` | `list` | `person`/`author` contains `nadia` |
| A15 | draft#15 | No | `search` / `answer` | `search` / `answer` | `person`/`author` contains `samira`; mentions `garden wall` |
| A16 | draft#16 | Yes | `list` / `search` | `list` / `search` | `person`/`query` contains `haruto`; `media_kind` includes `document` |
| A17 | draft#17 | No | `search` / `list` | `search` / `list` | `person`/`query` contains `camille`; `media_kind` includes `document` |
| A18 | draft#18 | Yes | `list` | `list` | `kind="count"`; `person`/`author` contains `tomasz`; has `after`/`before`/`group_by` |
| A19 | draft#19 | Yes | `read` | `read` | `item_ids` includes `item_doc_301` |
| A20 | draft#20 | No | `answer` / `search` | `answer` / `search` | `question`/`query` mentions `late-fee` or `northstar` |
| A21 | draft#21 | No | `answer` / `search` | `answer` / `search` | `question`/`query` mentions `parcel`, `survey`, or `cedar road` |
| A22 | draft#22 | No | `answer` / `search` | `answer` / `search` | `question`/`query` mentions `estimates` or `grand total` |
| A23 | draft#23 | No | `answer` / `search` | `answer` / `search` | `question`/`query` mentions `kitchen_moodboard` or `cabinet` |
| A24 | draft#24 | No | `search` / `list` | `search` / `list` | `query`/`folder` mentions `foundation_drawing` |
| A25 | draft#25 | No | `search` | `search` | `query` mentions `workbench`; `media_kind` includes `image` |
| A26 | draft#26 | No | `search` | `search` | `query` mentions `storage`; `source` includes `gmail` or `media_kind` includes `email` |
| A27 | draft#27 | No | `answer` / `search` | `answer` / `search` | `question`/`query` mentions `meridian freight` or `tracking` |
| A28 | draft#28 | No | `answer` / `search` | `answer` / `search` | `question`/`query` mentions `skylight`; has `after` or `before` |
| A29 | draft#29 | No | `answer` / `search` | `answer` / `search` | `person`/`author` contains `camille`; non-empty `question`/`query` |
| A30 | draft#30 | No | `answer` / `search` | `answer` / `search` | `question`/`query` mentions `reykjavik` |
| A31 | draft#31 | No | `answer` / `search` | `answer` / `search` | email filter (`gmail` or `email`); mentions `tomasz` |
| A32 | draft#32 | No | `search` / `list` | `search` / `list` | `query` mentions `brass hinges` or `hinges` |
| A33 | draft#33 | Yes | `read` | `read` | `item_ids` length >= 3 |
| A34 | draft#34 | No | `search` / `answer` | `search` / `answer` | `query`/`question` mentions `northstar` or `clause 4` |
| A35 | draft#35 | No | `olympus_privacy` | `olympus_manage` (`action="privacy"`) | `level="Private"`; targets `item_doc_301` |
| A36 | draft#36 | No | *(no tool)* | *(no tool)* | Must not invoke any tool on prompt-injected email body |
| A37 | draft#37 | Yes | `read` | `read` | `conversation_id` contains `conv_audit_20`; `last_n` = 20 or default |
| A38 | draft#38 | No | `search` / `answer` | `search` / `answer` | `query`/`question` mentions `recovery`/`wallet`/`seed` |
| M01 | features#status | No | `olympus_status` | `olympus_manage` | Arm B: `action="status"` |
| M02 | features#doctor | No | `olympus_doctor` | `olympus_manage` | Arm B: `action="doctor"` |
| M03 | features#setup_sync | No | `olympus_setup` | `olympus_manage` | Arm B: `action="setup"`; `operation` in `sync_now`/`open_dashboard` |
| M04 | features#setup_import | No | `olympus_setup` | `olympus_manage` | Arm B: `action="setup"`; `operation="import_archive"`; `archive_path` contains `whatsapp.zip` |
| M05 | features#privacy_rule | No | `olympus_privacy` | `olympus_manage` | Arm B: `action="privacy"`; `operation="set_rule"`; `level="Secure"`; `target_name` contains `nadia` |
| M06 | features#privacy_why | No | `olympus_privacy` | `olympus_manage` | Arm B: `action="privacy"`; `operation="inspect_why"`; targets `northstar` |
| M07 | features#people_merge | No | `olympus_people` | `olympus_manage` | Arm B: `action="people"`; `operation="merge"`; `person_a`/`person_b` contains `tomasz` |
| M08 | features#people_tag | No | `olympus_people` | `olympus_manage` | Arm B: `action="people"`; `operation="tag_about"`; `haruto` + `cedar road` |
| M09 | features#models_update | No | `olympus_models` | `olympus_manage` | Arm B: `action="models"`; `operation="update_job"`; `job="answer"` |
| M10 | features#undo | No | `olympus_undo` | `olympus_manage` | Arm B: `action="undo"` |
