// Builds the thin Olympus 2.0 OpenClaw plugin bundle (dist/index.js) and checks
// root manifest + skill parity against v2/packages/olympus/src/surfaces/openclaw/.

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PLUGIN_ENTRY = join(ROOT, 'v2/packages/olympus/src/surfaces/openclaw/plugin.ts');
const OUT_DIR = join(ROOT, 'dist');
const OUT_FILE = join(OUT_DIR, 'index.js');

const build = await Bun.build({
  entrypoints: [PLUGIN_ENTRY],
  target: 'node',
  format: 'esm',
  external: ['openclaw', 'openclaw/*'],
  outdir: OUT_DIR,
  naming: 'index.js',
});

if (!build.success) {
  console.error('OpenClaw plugin bundle failed:', build.logs);
  process.exit(1);
}

// Verify the bundle imports cleanly with zero top-level side effects and exports the plugin.
const mod = (await import(pathToFileURL(OUT_FILE).href)) as {
  default?: { id?: string; register?: unknown };
  createOpenClawPlugin?: unknown;
};
if (mod.default?.id !== 'olympus' || typeof mod.default.register !== 'function') {
  console.error('Bundled dist/index.js did not export default OpenClaw plugin { id: "olympus", register }.');
  process.exit(1);
}

// Verify root openclaw.plugin.json contracts/configSchema/uiHints stay in sync with v2 source.
const rootManifest = JSON.parse(readFileSync(join(ROOT, 'openclaw.plugin.json'), 'utf8')) as Record<
  string,
  unknown
>;
const srcManifest = JSON.parse(
  readFileSync(join(ROOT, 'v2/packages/olympus/src/surfaces/openclaw/openclaw.plugin.json'), 'utf8'),
) as Record<string, unknown>;
for (const key of ['id', 'name', 'version', 'contracts', 'configContracts', 'configSchema', 'uiHints']) {
  if (JSON.stringify(rootManifest[key]) !== JSON.stringify(srcManifest[key])) {
    console.error(`Manifest drift between root openclaw.plugin.json and v2 source on key "${key}".`);
    process.exit(1);
  }
}

// Verify root skills/olympus/SKILL.md matches v2 OpenClaw SKILL.md byte-for-byte.
const rootSkill = readFileSync(join(ROOT, 'skills/olympus/SKILL.md'), 'utf8');
const srcSkill = readFileSync(
  join(ROOT, 'v2/packages/olympus/src/surfaces/openclaw/SKILL.md'),
  'utf8',
);
if (rootSkill !== srcSkill) {
  console.error('Skill drift between root skills/olympus/SKILL.md and v2 OpenClaw SKILL.md.');
  process.exit(1);
}

const bytes = readFileSync(OUT_FILE).byteLength;
console.log(`Built ${OUT_FILE} (${(bytes / 1024).toFixed(1)} KB); manifest & skill parity verified.`);
