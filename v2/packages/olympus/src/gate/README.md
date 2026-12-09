# Privacy Gate and Delivery (`gate/`, `delivery/`)

The privacy gate (`gate/`) is the sole minter of `ReadScope` values above level 0 and the single
authority that resolves who is asking (`whoAsks` + `ASKER_PERMISSIONS` in `turn.ts`), decides
Secure read units from a metadata-only verb probe (`createMetadataReadScope`) and enforces them in
one unit-scoped read (`ReadScope.secureUnits`), delegates owner-rule checks and writes atomically to
`Store.checkOwnerRuleChange` / `Store.applyOwnerRuleChange`, holds approvals, enforces per-turn
caps, checks owner-tap operations, and validates `import_archive` paths. Delivery (`delivery/`)
handles byte-exact direct-send handoffs, verbatim fallbacks, withheld-search notices, and the
content-free audit log.

## Defaults and entry-point boundaries (Amendment 22)

- Never reads `process.env`, `Bun.env`, the home folder, the temporary folder, or `process.cwd()`.
- Takes `dataDir`, `importRoot`, `dashboardBaseUrl`, and `limits` from its caller.
- Both `dataDir` and `importRoot`, when provided, must be absolute paths; a relative `importRoot`
  stops gate startup naming `import_root`.
- Default dashboard base URL is built from `ENGINE_DEFAULT_HOST` and `ENGINE_DEFAULT_PORT` in
  `../install-defaults.ts`.

## Files this lane makes

All files written by `gate/` and `delivery/` live directly inside the absolute `dataDir` handed in
at startup:

- `standing-job-grants.json` — approved standing grants for scheduled jobs (`job_id` +
  `instructions_hash`), persisted with owner-only permissions (`0o600`) across engine restarts.
- `standing-job-grants.json.tmp.<pid>.<uuid>` — short-lived temporary file beside
  `standing-job-grants.json` used for atomic write-and-rename updates.
- `audit.jsonl` — content-free JSONL audit log of Secure releases and direct-send delivery
  acknowledgements.
- `audit.jsonl.1` — single rotated copy of `audit.jsonl` created when appending would exceed
  `AUDIT_LOG_MAX_BYTES`.
