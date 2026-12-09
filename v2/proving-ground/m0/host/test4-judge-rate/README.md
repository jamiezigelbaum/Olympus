# M0 Test 4 - judge rate on Delphi

`judge-rate.ts` measures how fast Delphi judges 200 windows each of 1,200, 2,000 and 4,000
characters of made-up English and Portuguese text (alternating, seeded), one call at a time
(concurrency 1), the way v1's privacy judge calls it.

Source of the request shape: git tag `v1-archive`, `src/workers/classification/sniffer.ts`
(system prompt, content-pass user prompt), `sniffer-decision.ts` (the transport) and
`sniffer-decision-mass.ts` (the decoder). Sparta's judge is the Qwen 35B-A3B lane on
llama.cpp in "decision mode": `/apply-template` renders the chat template once (thinking
off), `/tokenize` finds the first token of `personal`/`private`, one `/completion` with
`n_predict: 0` primes the shared prefix, then each window is one `/completion` with
`n_predict: 1, n_probs: 40, temperature: 0, cache_prompt: true, id_slot: 0`, with the reply
prefilled as `{"verdicts":[{"i":1,"tier":"`. v1 sends no `max_tokens` or `response_format`
here. A "parse failure" is a reply whose top-40 token mass covers under 0.9 of
personal/private (v1's no-verdict case); an "HTTP error" is a failed or non-2xx call.
The excerpt is the window itself, with a made-up title as "Names"; no owner description is sent.

The script opens its own `ssh -N -L 28190:127.0.0.1:8090 delphi` (override with
`M0_JUDGE_SSH_HOST`, `M0_JUDGE_LOCAL_PORT`) and closes it on exit. It only reads Delphi's
`/health` and posts the judge calls above (plus the stateless template/tokenize calls and
one prefix-priming completion that v1 also makes). Nothing on Delphi is changed.

```bash
bun judge-rate.ts <out-dir> [windows-per-size=200]   # writes <out-dir>/4-rate-delphi.json
```

Output is validated against an in-script Rule-2 schema (`../common/validate-result.ts`):
numbers and short enums only. `run-overnight.sh` runs the full 600, then copies the JSON to
`olympus-ops/docs/v2/m0-results/test-4-rate-delphi.json` and commits and pushes it there.
