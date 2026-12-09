# Proving-Ground Grader

Entry point: `bun v2/proving-ground/grader/run.ts <run-file.json>`

## Path Conventions (Rule 7)

1. **Relative run-file and config paths:** The run-file argument passed to `run.ts` and every relative path inside the run file (`archive_dir`, `output_file`, `proxy_log`, `token_file`, `secure_token_file`, `models_file`, `transcript_file`, `rss_log`, `ceilings_file`, `p10_result`, `target_evidence`) are resolved against the process working directory (`process.cwd()`).
2. **Checkout root from the grader source directory:** The repository checkout root (`repoRoot`, used to locate `targets.json`, `protected-files.txt`, `v2/packages/memory-core/src/limits.ts`, measured package directories, and `v2` type sources) is resolved relative to `v2/proving-ground/grader/` (`../../..` from `import.meta.url`).
3. **External receipt paths relative to the checkout:** Relative `source_file` entries in `target_evidence` and milestone record target rows are resolved against `repoRoot`; absolute paths are used as given.
4. **Git executable for `commit_sha`:** When no explicit `commitSha` is supplied, `record.ts` reads `HEAD` by invoking `git rev-parse HEAD` in `repoRoot` via `execFileSync` (no shell), locating `git` from the process's inherited `PATH`.

## Output and Input Handles

- Both grader outputs (`proxy_log` and `output_file`) are created up front with exclusive create (`openSync(..., 'wx')`) in `schema.ts:createGraderFile`, and every byte written to them goes solely through their open file descriptors (`writeSync`) with no subsequent path operations.
- Run inputs are opened once and read through a single handle via `RunInputs` in `schema.ts`.
