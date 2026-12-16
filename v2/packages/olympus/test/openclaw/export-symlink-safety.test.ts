import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from '../../../../testkit.ts';
import {
  resolveSafeWorkspaceExportPath,
  writeWorkspaceExportFile,
} from '../../src/surfaces/openclaw/plugin.ts';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe('olympus_export workspace symlink safety', () => {
  test('writes a normal export into outputs/<filename> with mode 0600', async () => {
    const ws = await makeTempDir('olympus-export-ws-');
    const dest = await resolveSafeWorkspaceExportPath(ws, undefined, 'report.pdf');
    await writeWorkspaceExportFile(dest, new Uint8Array(Buffer.from('%PDF-1.7')));
    const content = await readFile(dest.absPath, 'utf8');
    expect(content).toBe('%PDF-1.7');
    const st = await stat(dest.absPath);
    expect(st.mode & 0o777).toBe(0o600);
  });

  test('refuses existing symlink at target file pointing outside workspace', async () => {
    const ws = await makeTempDir('olympus-export-ws-');
    const outside = await makeTempDir('olympus-export-out-');
    const externalFile = join(outside, 'secret.txt');
    await writeFile(externalFile, 'untouched');
    await mkdir(join(ws, 'outputs'), { recursive: true });
    await symlink(externalFile, join(ws, 'outputs', 'report.pdf'));

    await expect(resolveSafeWorkspaceExportPath(ws, undefined, 'report.pdf')).rejects.toThrow(
      /symlink/i,
    );
    expect(await readFile(externalFile, 'utf8')).toBe('untouched');
  });

  test('refuses dangling symlink at target file pointing outside workspace', async () => {
    const ws = await makeTempDir('olympus-export-ws-');
    const outside = await makeTempDir('olympus-export-out-');
    const externalTarget = join(outside, 'created-via-dangling-link.txt');
    await mkdir(join(ws, 'outputs'), { recursive: true });
    await symlink(externalTarget, join(ws, 'outputs', 'report.pdf'));

    await expect(resolveSafeWorkspaceExportPath(ws, undefined, 'report.pdf')).rejects.toThrow(
      /symlink/i,
    );
    await expect(stat(externalTarget)).rejects.toThrow();
  });

  test('refuses target symlink pointing into protected workspace root', async () => {
    const ws = await makeTempDir('olympus-export-ws-');
    await writeFile(join(ws, 'SOUL.md'), 'original soul');
    await mkdir(join(ws, 'outputs'), { recursive: true });
    await symlink(join(ws, 'SOUL.md'), join(ws, 'outputs', 'evil.md'));

    await expect(
      resolveSafeWorkspaceExportPath(ws, 'outputs/evil.md', 'ignored.md'),
    ).rejects.toThrow(/symlink/i);
    expect(await readFile(join(ws, 'SOUL.md'), 'utf8')).toBe('original soul');
  });

  test('refuses intermediate directory symlink pointing into protected workspace folder', async () => {
    const ws = await makeTempDir('olympus-export-ws-');
    await mkdir(join(ws, '.git'), { recursive: true });
    await mkdir(join(ws, 'outputs'), { recursive: true });
    await symlink(join(ws, '.git'), join(ws, 'outputs', 'link-to-git'));

    await expect(
      resolveSafeWorkspaceExportPath(ws, 'outputs/link-to-git/config', 'config'),
    ).rejects.toThrow(/symlink/i);
  });

  test('refuses intermediate directory symlink pointing outside workspace', async () => {
    const ws = await makeTempDir('olympus-export-ws-');
    const outside = await makeTempDir('olympus-export-out-');
    await mkdir(join(ws, 'outputs'), { recursive: true });
    await symlink(outside, join(ws, 'outputs', 'escape'));

    await expect(
      resolveSafeWorkspaceExportPath(ws, 'outputs/escape/sub/file.txt', 'file.txt'),
    ).rejects.toThrow(/symlink/i);
  });

  test('refuses protected workspace roots case-insensitively', async () => {
    const ws = await makeTempDir('olympus-export-ws-');
    await expect(resolveSafeWorkspaceExportPath(ws, 'soul.md', 'a.md')).rejects.toThrow(
      /protected/i,
    );
    await expect(resolveSafeWorkspaceExportPath(ws, '.GIT/config', 'a.txt')).rejects.toThrow(
      /protected/i,
    );
    await expect(
      resolveSafeWorkspaceExportPath(ws, '.openclaw/config.json', 'a.json'),
    ).rejects.toThrow(/protected/i);
  });

  test('writeWorkspaceExportFile itself enforces O_NOFOLLOW if symlink appears after resolution', async () => {
    const ws = await makeTempDir('olympus-export-ws-');
    const outside = await makeTempDir('olympus-export-out-');
    const externalFile = join(outside, 'raced.txt');
    await writeFile(externalFile, 'untouched');
    const dest = await resolveSafeWorkspaceExportPath(ws, 'outputs/raced.txt', 'raced.txt');
    await mkdir(join(ws, 'outputs'), { recursive: true });
    await symlink(externalFile, dest.absPath);

    await expect(
      writeWorkspaceExportFile(dest, new Uint8Array(Buffer.from('pwned'))),
    ).rejects.toThrow();
    expect(await readFile(externalFile, 'utf8')).toBe('untouched');
  });
});
