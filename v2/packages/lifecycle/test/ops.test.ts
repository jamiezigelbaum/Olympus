import { DEFAULT_LIMITS } from '@olympus/memory-core';
import { describe, expect, test } from '../../../testkit.ts';
import {
  buildServerTunnelPlan,
  checkForUpdate,
  checkLoopbackTunnel,
  compareSemver,
  runUpdateNow,
} from '../src/ops.ts';

describe('@olympus/lifecycle ops (Update now & server tunnel)', () => {
  test('compareSemver orders releases and pre-releases accurately', () => {
    expect(compareSemver('2.0.0', '2.0.0-alpha.0')).toBe(1);
    expect(compareSemver('2.0.1', '2.0.0')).toBe(1);
    expect(compareSemver('2.0.0', '2.0.0')).toBe(0);
    expect(compareSemver('1.9.9', '2.0.0')).toBe(-1);
  });

  test('checkForUpdate and runUpdateNow handle up-to-date, available, and install paths', async () => {
    const up = await checkForUpdate({
      currentVersion: '2.0.0',
      limits: DEFAULT_LIMITS,
      fetchLatest: async () => ({ version: '2.0.0' }),
    });
    expect(up.status).toBe('up_to_date');

    let installedVer = '';
    const updated = await runUpdateNow({
      currentVersion: '2.0.0-alpha.0',
      limits: DEFAULT_LIMITS,
      fetchLatest: async () => ({ version: '2.0.0', notes: 'Public 2.0 release' }),
      installRelease: async (info) => {
        installedVer = info.version;
        return { ok: true, message: `Installed v${info.version}` };
      },
    });
    expect(updated.status).toBe('updated');
    expect(installedVer).toBe('2.0.0');

    const unavail = await checkForUpdate({
      currentVersion: '2.0.0',
      limits: DEFAULT_LIMITS,
    });
    expect(unavail.status).toBe('unavailable');
  });

  test('buildServerTunnelPlan validates host/port and rejects shell metacharacters', async () => {
    const plan = buildServerTunnelPlan({ sshHost: 'sparta', remotePort: 18760 });
    expect(plan.command).toBe('ssh -N -L 18760:127.0.0.1:18760 sparta');
    expect(plan.dashboard_url).toBe('http://localhost:18760/');

    expect(() =>
      buildServerTunnelPlan({ sshHost: 'sparta; rm -rf /', remotePort: 18760 }),
    ).toThrow();
    expect(() => buildServerTunnelPlan({ sshHost: 'sparta', remotePort: 80 })).toThrow();

    const probe = await checkLoopbackTunnel({
      localPort: 18760,
      limits: DEFAULT_LIMITS,
      fetchImpl: (async () =>
        new Response('{"status":"ok"}', { status: 200 })) as unknown as typeof fetch,
    });
    expect(probe.reachable).toBe(true);
  });
});
