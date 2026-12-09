import { relative, isAbsolute, join } from 'node:path';
import { describe, expect, test } from '../../../testkit.ts';
import {
  ENGINE_DEFAULT_HOST,
  ENGINE_DEFAULT_PORT,
  ENV_DATA_DIR,
  ENV_PORT,
  type InstallFacts,
  resolveInstall,
  surfaceTokenPath,
} from '../src/install-defaults.ts';

const home = '/home/someone';
const mac: InstallFacts = { platform: 'darwin', home: '/Users/someone', env: {} };
const linux: InstallFacts = { platform: 'linux', home, env: {} };
const linuxXdg: InstallFacts = { platform: 'linux', home, env: { XDG_DATA_HOME: '/data/xdg' } };

function v1Folders(f: InstallFacts): string[] {
  const dataHome = f.env.XDG_DATA_HOME || join(f.home, '.local', 'share');
  return [
    join(f.home, '.olympus'),
    join(f.home, '.config', 'olympus'),
    join(dataHome, 'olympus'),
    join(dataHome, 'openclaw', 'olympus'),
    join(f.home, 'Library', 'Application Support', 'Olympus'),
  ];
}

function inside(child: string, parent: string): boolean {
  const r = relative(parent, child);
  return r === '' || (!r.startsWith('..') && !isAbsolute(r));
}

describe('install defaults (Amendment 22)', () => {
  test('default folder per platform', () => {
    expect(resolveInstall({}, mac).dataDir).toBe(
      '/Users/someone/Library/Application Support/Olympus2',
    );
    expect(resolveInstall({}, linux).dataDir).toBe('/home/someone/.local/share/olympus2');
    expect(resolveInstall({}, linuxXdg).dataDir).toBe('/data/xdg/olympus2');
  });

  test('the default is not, does not contain and is not inside any v1 folder', () => {
    for (const f of [mac, linux, linuxXdg]) {
      const d = resolveInstall({}, f).dataDir;
      for (const v1 of v1Folders(f)) {
        expect(inside(d, v1)).toBe(false);
        expect(inside(v1, d)).toBe(false);
      }
    }
  });

  test('explicit, then environment, then default', () => {
    const env = { [ENV_DATA_DIR]: '/env/dir', [ENV_PORT]: '5000' };
    const f: InstallFacts = { ...linux, env };
    expect(resolveInstall({ dataDir: '/x', port: 7 }, f)).toEqual({
      dataDir: '/x',
      host: ENGINE_DEFAULT_HOST,
      port: 7,
    });
    expect(resolveInstall({}, f)).toEqual({ dataDir: '/env/dir', host: '127.0.0.1', port: 5000 });
    expect(resolveInstall({}, linux).port).toBe(ENGINE_DEFAULT_PORT);
  });

  test('a relative folder or a bad port is an error, never a fallback', () => {
    expect(() => resolveInstall({ dataDir: 'rel/dir' }, linux)).toThrow();
    expect(() => resolveInstall({}, { ...linux, env: { [ENV_DATA_DIR]: 'rel' } })).toThrow();
    for (const p of [0, -1, 65536, 1.5, Number.NaN]) {
      expect(() => resolveInstall({ port: p }, linux)).toThrow();
    }
    for (const p of ['', 'abc', '80x', '0', '65536', '1e3', ' 80']) {
      expect(() => resolveInstall({}, { ...linux, env: { [ENV_PORT]: p } })).toThrow();
    }
  });

  test('surface token path stays in the data folder', () => {
    expect(surfaceTokenPath('/d', 'mcp')).toBe('/d/tokens/mcp.token');
    for (const s of ['', '../x', 'a/b', 'A', '.x', 'a.b']) {
      expect(() => surfaceTokenPath('/d', s)).toThrow();
    }
  });
});
