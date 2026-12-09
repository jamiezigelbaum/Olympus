// Wall 1 belt (playlists, concat lists, outside references), Wall 2 JPEG re-encode,
// and Wall 3 tested export list constant.

import { spawnSync } from 'node:child_process';
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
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
import { canary, taggedPng, taggedWav } from './fixtures/media-boundary.ts';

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

test('wall 1 refuses playlists and concat lists naming an outside canary across every media MIME type', async () => {
  await withTempDir('l9-wall1-lists-', async (work) => {
    const root = join(work, 'inputs');
    const outside = join(work, 'outside');
    await mkdir(root);
    await mkdir(outside);
    const secretMarker = 'synthetic-playlist-canary-bytes';
    const secretFile = join(outside, 'secret.txt');
    await writeFile(secretFile, secretMarker);

    const payloads = [
      {
        name: 'playlist.m3u8',
        content: `#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:10\n#EXTINF:1.0,\nfile://${secretFile}\n#EXT-X-ENDLIST\n`,
      },
      {
        name: 'concat.txt',
        content: `ffconcat version 1.0\nfile '${secretFile}'\n`,
      },
    ];

    const { models, calls } = recordingRouter();
    const extractor = mediaExtractor(root, models, DEFAULT_LIMITS);
    expect(extractor.supportedMimeTypes.length).toBeGreaterThan(0);

    for (const [pIdx, payload] of payloads.entries()) {
      for (const [mIdx, mime] of extractor.supportedMimeTypes.entries()) {
        const filePath = join(root, `attack-${pIdx}-${mIdx}-${payload.name}`);
        await writeFile(filePath, payload.content);
        const result = await extractor.extract({
          item_id: `list-${pIdx}-${mIdx}`,
          file_path: filePath,
          filename: payload.name,
          mime_type: mime,
          size_bytes: Buffer.byteLength(payload.content),
        });
        expect(result.status).toBe('failed');
        const observed = JSON.stringify({ result, calls });
        expect(observed).not.toContain(secretMarker);
        expect(calls).toEqual([]);
      }
    }
  });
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

function makeQuickTimeExternalRef(targetPath: string, sampleCount: number): Buffer {
  const box = (type: string, payload: Buffer): Buffer => {
    const hdr = Buffer.alloc(8);
    hdr.writeUInt32BE(8 + payload.length, 0);
    hdr.write(type, 4, 'ascii');
    return Buffer.concat([hdr, payload]);
  };
  const fullBox = (type: string, ver: number, flags: number, payload: Buffer): Buffer => {
    const vf = Buffer.alloc(4);
    vf.writeUInt32BE(((ver & 0xff) << 24) | (flags & 0xffffff), 0);
    return box(type, Buffer.concat([vf, payload]));
  };
  const u32 = (n: number): Buffer => {
    const b = Buffer.alloc(4);
    b.writeUInt32BE(n >>> 0, 0);
    return b;
  };
  // External url data reference (flags = 0 -> outside file reference).
  const urlBox = fullBox('url ', 0, 0, Buffer.from(`${targetPath}\0`, 'utf8'));
  const dref = fullBox('dref', 0, 0, Buffer.concat([u32(1), urlBox]));
  const dinf = box('dinf', dref);
  const sowt = Buffer.alloc(28);
  sowt.writeUInt16BE(1, 6);
  sowt.writeUInt16BE(1, 16);
  sowt.writeUInt16BE(16, 18);
  sowt.writeUInt32BE(16000 << 16, 24);
  const stsd = fullBox('stsd', 0, 0, Buffer.concat([u32(1), box('sowt', sowt)]));
  const stts = fullBox('stts', 0, 0, Buffer.concat([u32(1), u32(sampleCount), u32(1)]));
  const stsc = fullBox('stsc', 0, 0, Buffer.concat([u32(1), u32(1), u32(sampleCount), u32(1)]));
  const stsz = fullBox('stsz', 0, 0, Buffer.concat([u32(2), u32(sampleCount)]));
  // Point past the end of the ~500-byte stub container into the outside canary WAV's audio payload.
  const stco = fullBox('stco', 0, 0, Buffer.concat([u32(1), u32(2048)]));
  const stbl = box('stbl', Buffer.concat([stsd, stts, stsc, stsz, stco]));
  const minf = box('minf', Buffer.concat([fullBox('smhd', 0, 0, Buffer.alloc(4)), dinf, stbl]));
  const mdhd = Buffer.alloc(20);
  mdhd.writeUInt32BE(16000, 8);
  mdhd.writeUInt32BE(sampleCount, 12);
  const hdlr = fullBox(
    'hdlr',
    0,
    0,
    Buffer.concat([Buffer.alloc(4), Buffer.from('soun'), Buffer.alloc(13)]),
  );
  const mdia = box('mdia', Buffer.concat([fullBox('mdhd', 0, 0, mdhd), hdlr, minf]));
  const tkhd = Buffer.alloc(80);
  tkhd.writeUInt32BE(1, 8);
  tkhd.writeUInt32BE(sampleCount, 16);
  const trak = box('trak', Buffer.concat([fullBox('tkhd', 0, 3, tkhd), mdia]));
  const mvhd = Buffer.alloc(96);
  mvhd.writeUInt32BE(16000, 8);
  mvhd.writeUInt32BE(sampleCount, 12);
  mvhd.writeUInt32BE(2, 92);
  const moov = box('moov', Buffer.concat([fullBox('mvhd', 0, 0, mvhd), trak]));
  const ftyp = box('ftyp', Buffer.from('qt  \0\0\0\0qt  ', 'latin1'));
  return Buffer.concat([ftyp, moov]);
}

test('wall 1 (b) QuickTime container with external data reference cannot read canary recording', async () => {
  await withTempDir('l9-wall1-qt-dref-', async (work) => {
    const root = join(work, 'inputs');
    const outside = join(work, 'outside');
    await mkdir(root);
    await mkdir(outside);
    const canaryWav = join(outside, 'canary.wav');
    await writeFile(canaryWav, taggedWav(1));
    const movPath = join(root, 'external-ref.m4a');
    const movBytes = makeQuickTimeExternalRef(canaryWav, 8000);
    await writeFile(movPath, movBytes);

    const { models, calls } = recordingRouter();
    const extractor = mediaExtractor(root, models, DEFAULT_LIMITS);
    const res = await extractor.extract({
      item_id: 'qt-dref-1',
      file_path: movPath,
      filename: 'external-ref.m4a',
      mime_type: 'audio/mp4',
      size_bytes: movBytes.length,
    });
    expect(res.status).toBe('failed');
    expect(calls).toEqual([]);
    expect(JSON.stringify(res)).not.toContain(canary.audio);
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
