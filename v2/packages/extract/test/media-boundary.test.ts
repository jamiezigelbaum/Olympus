import { execFile } from 'node:child_process';
import { mkdir, readFile, readdir, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import ts from 'typescript';
import { expect, fail, test, withTempDir } from '../../../testkit.ts';
import { canary, taggedPng, taggedWav } from './fixtures/media-boundary.ts';
import type { BoundaryObservation, Scenario } from './fixtures/media-boundary.ts';

const run = promisify(execFile);
const fixture = fileURLToPath(new URL('./fixtures/media-boundary.ts', import.meta.url));

async function observe(scenario: Scenario, dir: string, providerToken: string = canary.provider) {
  const report = join(dir, 'observation.json');
  const { stdout, stderr } = await run(process.execPath, [fixture, scenario, dir, providerToken], {
    cwd: dir,
  });
  const observation = JSON.parse(await readFile(report, 'utf8')) as BoundaryObservation;
  const logs = [];
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    if (path === report || isFixtureInput(dir, path)) continue;
    logs.push(await readFile(path, 'latin1'));
  }
  return { ...observation, stdout, stderr, logs };
}

function isFixtureInput(dir: string, path: string): boolean {
  const stem = join(dir, canary.directory, canary.file);
  return ['.png', '.pdf', '.wav'].some((extension) => path === stem + extension);
}

function disclosures(observed: Awaited<ReturnType<typeof observe>>, tokens: readonly string[]) {
  const surfaces = {
    router: JSON.stringify(observed.calls),
    result: JSON.stringify(observed.result),
    stdout: observed.stdout,
    stderr: observed.stderr,
    logs: observed.logs.join('\n'),
  };
  return Object.entries(surfaces).flatMap(([surface, contents]) =>
    tokens.filter((token) => contents.includes(token)).map((token) => `${surface}: ${token}`),
  );
}

const pathTokens = [canary.file, canary.directory];

test('P9 refuses a selectable PDF text layer even when marked as a scan', async () => {
  await withTempDir('l9-pdf-', async (dir) => {
    const seen = await observe('pdf', dir);
    expect({
      jobs: seen.calls.map(({ job }) => job),
      disclosures: disclosures(seen, [canary.text, ...pathTokens]),
    }).toEqual({ jobs: [], disclosures: [] });
  });
});

test('P9 refuses a missing non-media path labelled audio before any transcribe call', async () => {
  await withTempDir('l9-missing-audio-', async (dir) => {
    const seen = await observe('missing-audio', dir);
    expect({
      jobs: seen.calls.map(({ job }) => job),
      disclosures: disclosures(seen, pathTokens),
    }).toEqual({ jobs: [], disclosures: [] });
  });
});

test('P9 sends pixels and the fixed instruction without embedded image metadata', async () => {
  await withTempDir('l9-image-', async (dir) => {
    const seen = await observe('image', dir);
    expect(seen.calls.map(({ job }) => job)).toEqual(['see']);
    const input = seen.calls[0]?.input as { prompt: string };
    expect(input.prompt).toBe(
      'Transcribe all visible text verbatim and describe the image factually.',
    );
    expect(seen.calls[0]?.media).toBeTruthy();
    expect(
      disclosures(seen, [
        canary.exif,
        canary.gps,
        canary.xmp,
        canary.comment,
        canary.author,
        ...pathTokens,
      ]),
    ).toEqual([]);
  });
});

test('P9 keeps raw audio paths and container tags out of direct transcribe calls', async () => {
  await withTempDir('l9-raw-audio-', async (dir) => {
    const seen = await observe('raw-audio', dir);
    expect(disclosures(seen, [canary.audio, ...pathTokens])).toEqual([]);
  });
});

test('P9 sends prepared audio without container tags, filenames or directory names', async () => {
  await withTempDir('l9-audio-', async (dir) => {
    const seen = await observe('audio', dir);
    expect(seen.calls.map(({ job }) => job)).toEqual(['transcribe']);
    expect(seen.calls[0]?.media).toMatch(/^RIFF....WAVE/s);
    expect(disclosures(seen, [canary.audio, ...pathTokens])).toEqual([]);
  });
});

for (const [scenario, jobs] of [
  ['see-error', ['see']],
  ['first-audio-error', ['transcribe']],
  ['later-audio-error', ['transcribe', 'transcribe']],
] as const) {
  test(`P9 ${scenario} returns a stable failure without provider error text`, async () => {
    await withTempDir('l9-provider-error-', async (dir) => {
      const first = await observe(scenario, dir);
      const alternate = 'l9_alternate_provider_error_canary';
      const second = await observe(scenario, dir, alternate);
      expect(first.calls.map(({ job }) => job)).toEqual(jobs);
      expect(second.calls.map(({ job }) => job)).toEqual(jobs);
      expect([
        ...disclosures(first, [canary.provider, ...pathTokens]),
        ...disclosures(second, [alternate, ...pathTokens]),
      ]).toEqual([]);
      expect(first.result).toEqual(second.result);
      const result = first.result as {
        code?: string;
        error?: string;
        details?: string | { code?: string; message?: string };
        receipt?: { extract_error?: string; extract_partial?: boolean; body_text?: string };
      };
      const details =
        typeof result.details === 'string'
          ? result.details
          : (result.details?.code ?? result.details?.message);
      const code = result.receipt?.extract_error ?? result.code ?? result.error ?? details;
      expect(code).toMatch(/^[a-z][a-z0-9_-]*$/i);
      if (scenario === 'later-audio-error') {
        expect(result.receipt?.extract_partial).toBe(true);
        expect(result.receipt?.body_text).toBe('Synthetic media read.');
      }
    });
  });
}

test('P9 file errors omit the source filename and directory from results and logs', async () => {
  await withTempDir('l9-file-error-', async (dir) => {
    const seen = await observe('bad-image', dir);
    expect(seen.calls).toEqual([]);
    expect(disclosures(seen, pathTokens)).toEqual([]);
  });
});

test('P9 keeps OCR-only output in body_text alongside a description', async () => {
  await withTempDir('l9-ocr-', async (dir) => {
    const seen = await observe('ocr', dir);
    const { receipt } = seen.result as { receipt: { body_text: string; extract_error: unknown } };
    if (!receipt) fail('Expected a store-bound extraction result for the image');
    expect(receipt.body_text).toContain(canary.ocr);
    expect(receipt.body_text).toContain('An ordinary photograph.');
    expect(JSON.stringify({ ...receipt, body_text: undefined })).not.toContain(canary.ocr);
    expect(disclosures({ ...seen, result: null }, [canary.ocr])).toEqual([]);
  });
});

for (const [scenario, extension, bytes] of [
  ['outside-link', '.png', taggedPng],
  ['outside-audio-link', '.wav', () => taggedWav(1)],
] as const) {
  test(`P9 ${scenario} refuses an escaping symlink before reading or routing media`, async () => {
    await withTempDir('l9-path-', async (dir) => {
      await withTempDir('l9-outside-', async (outsideDir) => {
        const root = join(dir, canary.directory);
        const outside = join(outsideDir, 'outside' + extension);
        await mkdir(root);
        await writeFile(outside, bytes());
        await symlink(outside, join(root, canary.file + extension));
        // Backdate atime so relatime filesystems also record the first content read.
        const before = new Date(0);
        await utimes(outside, before, new Date());
        const unread = (await stat(outside)).atimeMs;
        const seen = await observe(scenario, dir);
        const after = (await stat(outside)).atimeMs;
        await readFile(outside);
        expect((await stat(outside)).atimeMs).not.toBe(unread);
        expect({
          readOutside: after !== unread,
          jobs: seen.calls.map(({ job }) => job),
        }).toEqual({ readOutside: false, jobs: [] });
        expect(disclosures(seen, pathTokens)).toEqual([]);
      });
    });
  });
}

test('P9 only one function in the extract runner calls models.run', async () => {
  const root = fileURLToPath(new URL('../src/', import.meta.url));
  const callers = new Map<string, Set<ts.Node>>();
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !/\.[cm]?[jt]sx?$/.test(entry.name)) continue;
    const path = join(entry.parentPath, entry.name);
    const source = ts.createSourceFile(path, await readFile(path, 'utf8'), ts.ScriptTarget.Latest);
    const visit = (node: ts.Node, owner: ts.Node = source): void => {
      if (ts.isFunctionLike(node)) owner = node;
      if (ts.isCallExpression(node)) {
        const target = node.expression;
        const member = ts.isPropertyAccessExpression(target)
          ? target.name
          : ts.isElementAccessExpression(target)
            ? target.argumentExpression
            : undefined;
        if (
          member &&
          (ts.isIdentifier(member) || ts.isStringLiteral(member)) &&
          member.text === 'run' &&
          (ts.isPropertyAccessExpression(target) || ts.isElementAccessExpression(target)) &&
          /(?:^|\.)models$/.test(target.expression.getText(source))
        ) {
          const owners = callers.get(path) ?? new Set<ts.Node>();
          owners.add(owner);
          callers.set(path, owners);
        }
      }
      ts.forEachChild(node, (child) => visit(child, owner));
    };
    visit(source);
  }
  expect([...callers.keys()]).toEqual([join(root, 'runner.ts')]);
  const [owners] = callers.values();
  expect(owners?.size).toBe(1);
  expect([...owners!].every(ts.isFunctionLike)).toBe(true);
});
