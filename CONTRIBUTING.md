# Contributing to Olympus

Olympus 2.0 is built with TypeScript and Bun (`1.4.5`, pinned in `.bun-version` and `v2/.bun-version`).

Olympus is open source under the [MIT License](LICENSE) and is published by
Open Coordination Unlimited, Inc. Explore everything, run it, break it, and
tell us how it went.

## How to suggest changes

1. Fork the repository.
2. Branch, make your change, sign off each commit (`git commit -s`), and open
   a pull request.
3. Run the verification checks locally before pushing:
   ```bash
   bun run typecheck
   bun run build:plugin
   bun run test:connect-relay
   bun run test:exchange
   (cd v2 && bun run format:check && bun run typecheck && bun run check:boundaries && bun run test:bun)
   ```
4. The maintainer reviews and merges. There is no direct push access —
   every change lands through a PR.

Adding a new source connector? Start with
[v2/docs/USER_CONNECTOR_KIT.md](v2/docs/USER_CONNECTOR_KIT.md) and the built-in
connectors under `v2/connectors/`. Every package and connector change must keep
`cd v2 && bun run check:boundaries` at 0 breaches.

Bug reports and rough edges are as valuable as patches — open an issue
with what you saw, what you expected, and (if it's the install/onboarding
flow) what your agent said.

## Maintainer notes

- **Private history stays private.** The public repository is a fresh root: the
  pre-publication history holds personal data and lives only in the private
  `olympus-archived` repository. Never push `archive/*` tags, `--mirror`,
  `--all` or any old-history branch to this repository, and never make
  `olympus-archived` public.
- **Keep `v2/` boundaries at 0 breaches.** `v2/scripts/check-boundaries.ts`
  enforces strict package dependency walls, `/v1`-only surface isolation,
  no-network extraction sandboxing, and named limits. Fix violations in code —
  never weaken the boundary checker.
- **Keep the OpenClaw plugin bundle thin.** `bun run build:plugin` bundles
  `v2/packages/olympus/src/surfaces/openclaw/plugin.ts` into `dist/index.js`
  and checks parity with root `openclaw.plugin.json` and `skills/olympus/SKILL.md`.
  The OpenClaw plugin must remain a thin `/v1` HTTP client with zero top-level
  `await` and zero direct database imports.

## Contribution terms

By submitting a pull request or other contribution, you agree that:

1. You have the right to submit it, as certified by the
   [Developer Certificate of Origin 1.1](https://developercertificate.org/).
   The `Signed-off-by` line that `git commit -s` adds is that certification.
2. You license the contribution under the [MIT License](LICENSE), like the
   rest of Olympus.
3. You also grant Open Coordination Unlimited, Inc., which publishes Olympus,
   a perpetual, worldwide, irrevocable, royalty-free license to use,
   reproduce, modify, distribute, sublicense, and relicense your contribution
   as part of Olympus or derivative works, under any terms.
4. You provide the contribution as is, without warranty of any kind.

Plain-English version: contributions are welcome and credited in the history,
everyone can use them under MIT, and the publisher can make future licensing
decisions for the project as a whole.
