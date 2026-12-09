// Wall 1 sandbox structure, Wall 2 JPEG re-encode,
// and Wall 3 tested export list constant.

import { spawnSync } from 'node:child_process';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as extract from '@olympus/extract';
import { DEFAULT_LIMITS } from '@olympus/memory-core';
import ts from 'typescript';
import { expect, fail, test, withTempDir } from '../../../testkit.ts';
import {
  buildBwrapCommand,
  buildChildView,
  buildDarwinProfile,
  DARWIN_MACH_SERVICES,
  DARWIN_RUNTIME_READS,
  LINUX_RUNTIME_READS,
} from '../src/sandbox.ts';
import { mediaExtractor, readMedia, recordingRouter } from './fixtures/decoded-media.ts';
import { canary, taggedPng } from './fixtures/media-boundary.ts';

const EXPECTED_EXPORTS = ['createExtractRunner', 'runReaderChildIfMain'] as const;

test('wall 3 runtime value export list matches the tested constant exactly', () => {
  const names = Object.getOwnPropertyNames(extract).sort();
  expect(names).toEqual([...EXPECTED_EXPORTS].sort());
  for (const name of EXPECTED_EXPORTS) {
    expect(typeof extract[name]).toBe('function');
  }
  const extraSymbols = Object.getOwnPropertySymbols(extract).filter(
    (sym) => sym !== Symbol.toStringTag,
  );
  expect(extraSymbols).toEqual([]);
});

test('wall 2 freshly re-encodes tagged JPEG with EXIF/comment/trailing bytes into clean decoded pixels', async () => {
  await withTempDir('l9-wall2-jpeg-', async (dir) => {
    const seedPng = join(dir, 'seed.png');
    const jpgPath = join(dir, 'tagged.jpg');
    await writeFile(seedPng, taggedPng());
    const mk = spawnSync(
      'ffmpeg',
      [
        '-v',
        'error',
        '-y',
        '-nostdin',
        '-i',
        seedPng,
        '-metadata',
        `comment=${canary.comment}`,
        '-metadata',
        `artist=${canary.exif}`,
        jpgPath,
      ],
      { stdio: 'pipe' },
    );
    if (mk.status !== 0) fail(mk.stderr.toString());
    const trailing = 'synthetic-jpeg-trailing-marker';
    const raw = Buffer.concat([await readFile(jpgPath), Buffer.from(trailing)]);
    await writeFile(jpgPath, raw);

    const expectedPixels = spawnSync('ffmpeg', [
      '-v',
      'error',
      '-nostdin',
      '-i',
      jpgPath,
      '-frames:v',
      '1',
      '-pix_fmt',
      'rgba',
      '-f',
      'rawvideo',
      'pipe:1',
    ]);
    if (expectedPixels.status !== 0) fail(expectedPixels.stderr.toString());

    const { models, calls } = recordingRouter();
    const res = await readMedia(mediaExtractor(dir, models, DEFAULT_LIMITS), jpgPath, 'image/jpeg');
    expect(res.status).toBe('ready');
    expect(calls.map((c) => c.job)).toEqual(['see']);
    const sent = calls[0]!;
    expect(sent.bytes.includes(canary.comment)).toBe(false);
    expect(sent.bytes.includes(canary.exif)).toBe(false);
    expect(sent.bytes.includes(trailing)).toBe(false);
    const outPath = join(dir, 'sent-img');
    await writeFile(outPath, sent.bytes);
    const decoded = spawnSync('ffmpeg', [
      '-v',
      'error',
      '-nostdin',
      '-i',
      outPath,
      '-frames:v',
      '1',
      '-pix_fmt',
      'rgba',
      '-f',
      'rawvideo',
      'pipe:1',
    ]);
    expect(decoded.status).toBe(0);
    expect(decoded.stdout).toEqual(expectedPixels.stdout);
  });
});

test('wall 1 (c) exactly one site in src starts children for real work; probe is the only other', async () => {
  const srcRoot = fileURLToPath(new URL('../src/', import.meta.url));
  const spawnNames = new Set([
    'spawn',
    'spawnSync',
    'exec',
    'execSync',
    'execFile',
    'execFileSync',
    'fork',
  ]);
  const sites: { file: string; fn: string; callee: string }[] = [];
  for (const entry of await readdir(srcRoot, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !/\.[cm]?[jt]sx?$/.test(entry.name)) continue;
    const path = join(entry.parentPath, entry.name);
    const sf = ts.createSourceFile(path, await readFile(path, 'utf8'), ts.ScriptTarget.Latest);
    const visit = (node: ts.Node, fnName = '<top>'): void => {
      let current = fnName;
      if (ts.isFunctionDeclaration(node) && node.name) current = node.name.text;
      if (ts.isCallExpression(node)) {
        const expr = node.expression;
        const isRegexExec =
          ts.isPropertyAccessExpression(expr) &&
          expr.name.text === 'exec' &&
          ts.isRegularExpressionLiteral(expr.expression);
        const name = ts.isIdentifier(expr)
          ? expr.text
          : ts.isPropertyAccessExpression(expr)
            ? expr.name.text
            : null;
        if (!isRegexExec && name && spawnNames.has(name)) {
          sites.push({ file: entry.name, fn: current, callee: expr.getText(sf) });
        }
      }
      ts.forEachChild(node, (child) => visit(child, current));
    };
    visit(sf);
  }
  expect(sites).toEqual([
    { file: 'sandbox.ts', fn: 'probeFileConfinement', callee: 'spawnSync' },
    { file: 'sandbox.ts', fn: 'runSandboxedChild', callee: 'spawn' },
  ]);
});

test('wall 1 child view, macOS profile, and Linux bwrap command obey the from-nothing contract', async () => {
  await withTempDir('l9-wall1-view-', async (dir) => {
    const input = join(dir, 'in.txt');
    await writeFile(input, 'hi');
    expect(() => buildChildView('darwin', 'ffmpeg', { scratchDir: dir })).toThrow();

    const darwinView = buildChildView('darwin', process.execPath, {
      inputPath: input,
      scratchDir: dir,
    });
    expect(Object.keys(darwinView.env).sort()).toEqual(['HOME', 'LC_ALL', 'TMPDIR']);
    expect(DARWIN_MACH_SERVICES).toEqual([]);
    const profile = buildDarwinProfile(darwinView);
    expect(profile).toContain('(deny default)');
    expect(profile).toContain(`(allow process-exec (literal "${darwinView.programPath}"))`);
    expect(profile).not.toContain('(allow process-fork)');
    expect(profile).not.toContain('mach-lookup');
    for (const forbidden of [
      '"/opt/homebrew"',
      '"/usr/local"',
      '"/Library"',
      '"/private/var/db"',
    ]) {
      expect(profile).not.toContain(forbidden);
    }
    expect(DARWIN_RUNTIME_READS.every((r) => r.reason.length > 0)).toBe(true);

    const linuxView = buildChildView('linux', '/usr/bin/ffmpeg', {
      inputPath: input,
      scratchDir: dir,
    });
    expect(LINUX_RUNTIME_READS.every((r) => r.reason.length > 0)).toBe(true);
    expect(LINUX_RUNTIME_READS.some((r) => r.path === '/opt')).toBe(false);
    const bwrap = buildBwrapCommand(linuxView, ['-version']);
    expect(bwrap.args).toContain('--unshare-all');
    expect(bwrap.args).toContain('--tmpfs');
    expect(bwrap.args).toContain('--clearenv');
    expect(bwrap.args).not.toContain('/opt');
  });
});

test('wall 1 refuses a reader module whose Bun.build produces more than one output', async () => {
  await withTempDir('l9-wall1-multi-out-', async (dir) => {
    const asset = join(dir, 'side.bin');
    const mod = join(dir, 'multi-reader.ts');
    const input = join(dir, 'sample.txt');
    await writeFile(asset, Buffer.from([1, 2, 3, 4]));
    await writeFile(
      mod,
      [
        `import side from './side.bin' with { type: 'file' };`,
        `import { runReaderChildIfMain } from '${fileURLToPath(new URL('../src/index.ts', import.meta.url))}';`,
        `runReaderChildIfMain(import.meta.url, async () => ({ status: 'ready', text: String(side), partial: false }));`,
      ].join('\n'),
    );
    await writeFile(input, 'hello');
    const runner = extract.createExtractRunner({
      limits: DEFAULT_LIMITS,
      readers: [{ name: 'multi-out', supportedMimeTypes: ['text/plain'], modulePath: mod }],
    });
    const res = await runner.extract({
      item_id: 'multi-1',
      file_path: input,
      mime_type: 'text/plain',
      size_bytes: 5,
    });
    expect(res).toEqual({ status: 'failed', error: 'child_failed', retryable: false });
  });
});
