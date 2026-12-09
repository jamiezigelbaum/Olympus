# `@olympus/models`

Model registry, six-job router, single-sender transport with endings table and spend gate, provider adapters (`local`, `server`, `tinfoil`, `venice`), and local-runner downloader/supervisor.

This package owns no default data folder or port; callers pass `dataDir`, `modelsDir`, and the merged `Limits` object from the entry point (`resolveInstall` in `@olympus/olympus`).

## Files this lane makes

All paths are relative to the caller-supplied `dataDir` / `modelsDir` (typically `<dataDir>/models`):

- `<dataDir>/models.yaml` — read-only owner override file merged over the shipped default `models.yaml` (created by the owner or settings, never written by this package).
- `<modelsDir>/<artifact.name>` — verified pinned model or runtime archive file downloaded from `models.yaml`.
- `<modelsDir>/<artifact.name>.part` — temporary partial download beside its target, atomically renamed to `<artifact.name>` only after size and SHA-256 verification pass.
- `<modelsDir>/runtime/<sha256>/<extractedName>` — extracted native runtime library (for example `liblitert-lm.dylib` or `liblitert-lm.so`) verified against its pinned `extracted_sha256`.
- `<modelsDir>/runtime/<sha256>/<extractedName>.part` — temporary file beside its target used for the atomic rename of the extracted native library.
- `<modelsDir>/cache/` — LiteRT-LM embedding engine cache directory passed to the shipped helper via `--cache-dir`.
- `<dirname(modelPath)>/<extractedName>` — read-only fallback native library beside the model weights when `modelsDir` and `libraryPathResolver` are not set; loaded only after its pinned `extracted_sha256` matches.
- Child launcher: starts the shipped `src/local-runner/embed-helper.ts` with `process.execPath`.
