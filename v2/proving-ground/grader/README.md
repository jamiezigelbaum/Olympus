# Proving-Ground Grader

Entry point: `bun v2/proving-ground/grader/run.ts <run-file.json>`

## Path Conventions (Rule 7)

1. **Relative run-file and config paths:** The run-file argument passed to `run.ts` and every relative path inside the run file (`archive_dir`, `output_dir`, `token_file`, `secure_token_file`, `models_file`, `transcript_file`, `rss_log`, `ceilings_file`, `p10_result`, `target_evidence`) are resolved against the process working directory (`process.cwd()`).
2. **Checkout root from the grader source directory:** The repository checkout root (`repoRoot`, used to locate `targets.json`, `protected-files.txt`, `v2/packages/memory-core/src/limits.ts`, measured package directories, and `v2` type sources) is resolved relative to `v2/proving-ground/grader/` (`../../..` from `import.meta.url`).
3. **External receipt paths relative to the checkout:** Relative `source_file` entries in `target_evidence` and milestone record target rows are resolved against `repoRoot`; absolute paths are used as given.
4. **Git executable for `commit_sha`:** When no explicit `commitSha` is supplied, `record.ts` reads `HEAD` by invoking `git rev-parse HEAD` in `repoRoot` via `execFileSync` (no shell), locating `git` from the process's inherited `PATH`.

## Read-Before-Write and Output Handles

- Every run input (the run file, every file it names including `target_evidence` and each receipt it names, the archive documents, the token files, `protected-files.txt` and each file on it, the package size scan, `limits.ts`, and Git `HEAD`) is read whole through one handle via `RunInputs` in `schema.ts`, then sealed into `SealedRunInputs` before any write begins. After sealing, reading any path not already held throws.
- After the inputs are sealed, `openRunOutputs` creates `output_dir` with a single non-recursive `mkdirSync` (`createFreshOutputDir` in `../archive/util.ts`, failing if anything already exists at the path or if the parent is missing), then creates the fixed outputs `proxy.log` and `record.json` inside it with exclusive create (`openSync(..., 'ax')`) in `schema.ts:createGraderFile`. Every byte written to them goes solely through their open file descriptors (`writeSync`) with no subsequent path operations.
