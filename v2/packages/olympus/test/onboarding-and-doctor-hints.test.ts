import { DEFAULT_LIMITS, type ResolvedLimits } from '@olympus/memory-core';
import { describe, expect, test } from '../../../testkit.ts';
import { runEngineDoctor } from '../src/engine/service-files.ts';

const EMPTY_LIMITS: ResolvedLimits = {
  values: DEFAULT_LIMITS,
  overrides: {},
  overriddenNames: [],
  unapprovedRaises: [],
  unapprovedRaiseDetails: [],
  entries: [],
};

describe('Doctor headless macOS hint', () => {
  test('runEngineDoctor warns about macOS Keychain in headless SSH sessions and stays quiet for key-file', async () => {
    const baseCtx = {
      readyForReads: true,
      port: 41900,
      storeOpen: true,
      tokens: [],
      passkeys: [],
      limits: EMPTY_LIMITS,
      platform: 'darwin' as const,
      isHeadlessSession: true,
    };

    const warned = await runEngineDoctor({
      ...baseCtx,
      credentialKeyBackend: 'macos-keychain',
    });
    const check = warned.checks.find((c) => c.name === 'macos_headless_keychain');
    expect(check?.status).toBe('warn');
    expect(check?.message).toContain('olympus credentials rekey --backend key-file');
    expect(check?.message).toContain('olympus setup --system');

    const keyFileDoc = await runEngineDoctor({
      ...baseCtx,
      credentialKeyBackend: 'key-file',
    });
    expect(keyFileDoc.checks.find((c) => c.name === 'macos_headless_keychain')).toBeUndefined();

    const guiDoc = await runEngineDoctor({
      ...baseCtx,
      isHeadlessSession: false,
      credentialKeyBackend: 'macos-keychain',
    });
    expect(guiDoc.checks.find((c) => c.name === 'macos_headless_keychain')).toBeUndefined();
  });
});
