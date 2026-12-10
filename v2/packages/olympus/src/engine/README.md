# Engine

Class test door for this round. `must-hold: management rejects IDs of other kinds without changing any holder` sends requests to `POST /v1/manage` on a real loopback daemon. It seeds synthetic credentials through the credential store and compares all files in the test data directory byte for byte after each request.

## JSON Schema validator comparison

On Xanthos with Bun 1.4.5, `@cfworker/json-schema` 4.1.8 and Ajv 8.20.0 agreed on all 117 Draft-07 verdicts across the five tool schemas and the cases in `test/tools.test.ts`. Both accepted 104 and rejected 13. The existing per-operation field rules also ran in that suite. Those rules apply after schema validation.

| Validator | Bytes added to minified Bun bundle | Median fresh-process start-up |
| --- | ---: | ---: |
| Baseline without a validator | 0 | 24.45 ms |
| `@cfworker/json-schema` | 23,117 | 28.39 ms |
| Ajv | 124,435 | 96.48 ms |

The benchmark launched 30 fresh Bun processes per variant after one warm-up. It timed process launch through exit after loading the tool table. The validator variants also prepared and validated one payload against each schema. Bundle size is relative to the same entry point loading the table alone.

Keep the pinned `@cfworker/json-schema`. It matched Ajv on this corpus, added fewer bytes, and had lower start-up time. Ajv was used only for the comparison.

## Single-commit settings writes

Every management call commits with one atomic replace of one file (`policy.json` for `set_policy`, `unlock.json` for `open_dashboard_link`, and the binding holder for `set_limit`), and nothing after that commit turns the reply into a failure. For a tap-marked `set_limit` raise that must move both `policy.json` and `limits.yaml`, the non-binding holder is written first and the binding holder commits (when the file's row is above what is approved, `limits.yaml` is written first and `policy.json` commits; otherwise `policy.json` is written first and `limits.yaml` commits), and any write that would not change its file is skipped. Each of the three holder files (`policy.json`, `unlock.json`, `limits.yaml`) has one pure writer function shared by its atomic write path and `readHolderFile`, which rejects any present file that is not a regular file, fails its schema, or differs byte for byte from its writer's output for the parsed value (`limits.yaml` is parsed solely through `parseLimitsYaml`). `reconcileApprovedLimitRaises` clamps or removes any approval in `policy.json` above its row in `limits.yaml` (or absent from it) inside the policy step after every `set_limit` and at every startup before serving requests. Dashboard session renewals run in the unlock holder's own step after success. Both `startEngineDaemon` and `resetEngineUnlock` take `holdDataFolder` from their entry point for the life of the process; the hold has no release method and is freed only by the kernel when the process exits. During `stop()`, the daemon closes the HTTP listener and drains every in-flight request, awaits background queue startup, stops the queue, and closes the store without touching the folder hold; every stop step runs and all step errors are reported together, and the entry point ends the process once `stop()` settles.

## Files this lane makes

All paths are resolved inside the absolute `dataDir` (or `logDir`) handed in by the entry point (`v2/packages/olympus/src/engine/main.ts` via `resolveInstall` in `v2/packages/olympus/src/install-defaults.ts`). No engine module below the entry point reads `process.env`, `homedir()`, `tmpdir()`, or `process.cwd()`.

- `<dataDir>/policy.json`: owner policy settings (`version`, `policy_prompt`, `secure_send_mode`, `owner_direct_send_target`, `spending_caps_microusd`, `approved_limit_raises`, `updated_at`), written atomically with mode `0600` in a `0700` directory.
- `<dataDir>/limits.yaml`: persisted limit overrides formatted by `formatLimitsHolder`, written atomically by `set_limit`, and loaded once at startup via `readLimitsHolder` (`readHolderFile` with `LIMITS_HOLDER` using `parseLimitsYaml` + `mergeLimitsOverrides`).
- `<dataDir>/unlock.json`: passkey public keys, salted scrypt phrase hash, active dashboard sessions, and durable single-use dashboard links, written atomically with mode `0600` and removed by terminal `resetEngineUnlock`.
- `<target>.<pid>.<uuid>.tmp`: sibling temporary file beside any atomic write target (`policy.json`, `limits.yaml`, `unlock.json`), created with `wx` (`0600`), fsynced, and renamed onto `<target>` (unlinked on error).
- `<logDir>/engine.stdout.log` and `<logDir>/engine.stderr.log`: service stdout/stderr log paths configured by `renderLaunchdAgentPlist` (`logDir` defaults to `dataDir`).

Read-only / external storage notes:
- `doctor` checks existence only (`access`) of `<homeDir>/.openclaw`, `<homeDir>/.claude`, and `<homeDir>/.codex` inside the absolute `homeDir` handed in by the caller; it never reads inside them.
- Bearer tokens are stored through the handed-in `CredentialStore` under key prefix `surface_token:<token_id>`, never as plain files by this lane.
