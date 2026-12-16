// Builds a clean, publishable Olympus 2.0 release tarball (release-artifacts/olympus-<version>.tgz).
// Stages only explicit public files (no tests, proving-ground, private configs, or node_modules).

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC_PACKAGE_NAME = 'olympus';

interface PackageJson {
  name: string;
  version: string;
  private?: boolean;
  [key: string]: unknown;
}

const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as PackageJson;
const manifest = JSON.parse(readFileSync(join(ROOT, 'openclaw.plugin.json'), 'utf8')) as {
  version: string;
};

if (pkg.version !== manifest.version) {
  throw new Error(
    `Version mismatch: package.json (${pkg.version}) !== openclaw.plugin.json (${manifest.version}).`,
  );
}

// 1. Rebuild and verify dist/index.js + manifest/skill parity.
const build = spawnSync(process.execPath, [join(ROOT, 'scripts/build-plugin.ts')], {
  cwd: ROOT,
  stdio: 'inherit',
});
if (build.status !== 0) {
  throw new Error('scripts/build-plugin.ts failed.');
}

const releaseRoot = join(ROOT, '.release');
const stagingDir = join(releaseRoot, `${PUBLIC_PACKAGE_NAME}-${pkg.version}`);
const npmCacheDir = join(releaseRoot, 'npm-cache');
const artifactDir = join(ROOT, 'release-artifacts');
const artifactName = `${PUBLIC_PACKAGE_NAME}-${pkg.version}.tgz`;
const artifactPath = join(artifactDir, artifactName);

rmSync(releaseRoot, { recursive: true, force: true });
mkdirSync(stagingDir, { recursive: true });
mkdirSync(artifactDir, { recursive: true });

const stagedPaths: string[] = [];

function copyRelFile(relPath: string): void {
  const src = join(ROOT, relPath);
  const st = lstatSync(src);
  if (!st.isFile() || st.isSymbolicLink()) {
    throw new Error(`Expected regular non-symlink file: ${relPath}`);
  }
  const dest = join(stagingDir, relPath);
  mkdirSync(dirname(dest), { recursive: true });
  copyFileSync(src, dest);
  if (relPath === 'bin/olympus' || relPath.includes('/bin/') || relPath.endsWith('.py')) {
    chmodSync(dest, 0o755);
  }
  stagedPaths.push(relPath);
}

function copyDirRecursive(
  relDir: string,
  filter: (relPath: string) => boolean = () => true,
): void {
  const absDir = join(ROOT, relDir);
  if (!existsSync(absDir)) return;
  for (const entry of readdirSync(absDir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const childRel = join(relDir, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(childRel, filter);
    } else if (entry.isFile() && filter(childRel)) {
      copyRelFile(childRel);
    }
  }
}

// Root plugin & CLI files
for (const file of [
  'LICENSE',
  'README.md',
  'CHANGELOG.md',
  'SECURITY.md',
  'THIRD_PARTY_NOTICES.md',
  'docs/QUICKSTART.md',
  'docs/UPGRADE_V1_TO_V2.md',
  'v2/docs/USER_CONNECTOR_KIT.md',
  'openclaw.plugin.json',
  'assets/icon.png',
  'index.js',
  'dist/index.js',
  'bin/olympus',
  'skills/olympus/SKILL.md',
  'v2/package.json',
  'v2/bun.lock',
  'v2/.bun-version',
  'v2/tsconfig.base.json',
  'v2/tsconfig.json',
  'v2/scripts/olympus-cli.ts',
  'scripts/telegram-telethon-reader.py',
  'scripts/telegram-requirements.txt',
]) {
  copyRelFile(file);
}

// v2 workspace packages, connectors, and migrate-v1 (production source + manifests + runtime assets)
for (const group of ['v2/packages', 'v2/connectors', 'v2/tools']) {
  for (const entry of readdirSync(join(ROOT, group), { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const base = join(group, entry.name);
    copyRelFile(join(base, 'package.json'));
    if (existsSync(join(ROOT, base, 'models.yaml'))) {
      copyRelFile(join(base, 'models.yaml'));
    }
    copyDirRecursive(join(base, 'src'), (rel) => !rel.endsWith('.test.ts'));
    if (group === 'v2/connectors' && existsSync(join(ROOT, base, 'bin'))) {
      copyDirRecursive(
        join(base, 'bin'),
        (rel) => !rel.includes('/__pycache__/') && !rel.endsWith('.pyc'),
      );
    }
  }
}

// WhatsApp bridge Go source (MIT/source-only distribution — never prebuilt GPL binaries)
copyDirRecursive(
  'tools/whatsapp-bridge',
  (rel) =>
    !rel.endsWith('_test.go') &&
    !rel.includes('/bin/') &&
    (rel.endsWith('.go') ||
      rel.endsWith('go.mod') ||
      rel.endsWith('go.sum') ||
      rel.endsWith('README.md')),
);

// Write public package.json (stripped of private flag & dev scripts)
const publicPkg: Record<string, unknown> = {
  ...pkg,
  name: PUBLIC_PACKAGE_NAME,
  files: [...stagedPaths].sort(),
};
delete publicPkg.private;
delete publicPkg.scripts;
delete publicPkg.devDependencies;
writeFileSync(join(stagingDir, 'package.json'), `${JSON.stringify(publicPkg, null, 2)}\n`);

rmSync(artifactPath, { force: true });
const pack = spawnSync('npm', ['pack', '--json', '--pack-destination', artifactDir], {
  cwd: stagingDir,
  env: { ...process.env, npm_config_cache: npmCacheDir },
  encoding: 'utf8',
});
if (pack.status !== 0) {
  throw new Error(`npm pack failed:\n${pack.stderr || pack.stdout}`);
}
const result = (JSON.parse(pack.stdout) as Array<{ filename: string; integrity: string; size: number }>)[0];
if (!result || result.filename !== artifactName) {
  throw new Error(`Unexpected npm pack result: ${pack.stdout}`);
}

const sha256 = createHash('sha256').update(readFileSync(artifactPath)).digest('hex');
console.log(`Wrote ${relative(ROOT, artifactPath)} (${(result.size / 1024).toFixed(1)} KB)`);
console.log(`SHA-256: ${sha256}`);
console.log(`npm integrity: ${result.integrity}`);
