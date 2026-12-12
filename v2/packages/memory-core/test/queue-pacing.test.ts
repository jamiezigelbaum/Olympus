import { DEFAULT_LIMITS } from '@olympus/memory-core';
import { createPacingController, resolveIndexingPacing } from '@olympus/memory-core/queue';
import { describe, expect, test } from '../../../testkit.ts';

const DAYTIME_MS = new Date(2026, 11, 12, 14, 0, 0).getTime();
const OVERNIGHT_LATE_MS = new Date(2026, 11, 12, 23, 30, 0).getTime();
const OVERNIGHT_EARLY_MS = new Date(2026, 11, 12, 3, 15, 0).getTime();

describe('laptop 2-check / 2-speed indexing pacing policy (R43)', () => {
  test('desktop or server without battery always runs at full speed', () => {
    const d = resolveIndexingPacing(
      { is_laptop: false, on_power: true, idle_ms: 0 },
      DEFAULT_LIMITS,
      DAYTIME_MS,
    );
    expect(d.status.mode).toBe('full');
    expect(d.status.reason).toBe('desktop_or_server');
    expect(d.batchLimit).toBe(DEFAULT_LIMITS.JUDGE_BATCH_SIZE);
    expect(d.pauseMs).toBe(0);
  });

  test('laptop on battery trickles even overnight or when idle', () => {
    const d = resolveIndexingPacing(
      { is_laptop: true, on_power: false, idle_ms: DEFAULT_LIMITS.LAPTOP_IDLE_THRESHOLD_MS * 2 },
      DEFAULT_LIMITS,
      OVERNIGHT_EARLY_MS,
    );
    expect(d.status.mode).toBe('trickle');
    expect(d.status.reason).toBe('on_battery');
    expect(d.batchLimit).toBe(DEFAULT_LIMITS.LAPTOP_TRICKLE_CONCURRENCY);
    expect(d.pauseMs).toBe(DEFAULT_LIMITS.LOCAL_MODEL_START_POLL_MS);
  });

  test('laptop on power trickles while actively in use during the day', () => {
    const d = resolveIndexingPacing(
      { is_laptop: true, on_power: true, idle_ms: 10_000 },
      DEFAULT_LIMITS,
      DAYTIME_MS,
    );
    expect(d.status.mode).toBe('trickle');
    expect(d.status.reason).toBe('laptop_in_use');
    expect(d.batchLimit).toBe(DEFAULT_LIMITS.LAPTOP_TRICKLE_CONCURRENCY);
  });

  test('laptop on power runs full speed when idle >= threshold or overnight', () => {
    const idleFull = resolveIndexingPacing(
      { is_laptop: true, on_power: true, idle_ms: DEFAULT_LIMITS.LAPTOP_IDLE_THRESHOLD_MS },
      DEFAULT_LIMITS,
      DAYTIME_MS,
    );
    expect(idleFull.status.mode).toBe('full');
    expect(idleFull.status.reason).toBe('on_power_idle');
    expect(idleFull.batchLimit).toBe(DEFAULT_LIMITS.JUDGE_BATCH_SIZE);

    const lateFull = resolveIndexingPacing(
      { is_laptop: true, on_power: true, idle_ms: 0 },
      DEFAULT_LIMITS,
      OVERNIGHT_LATE_MS,
    );
    expect(lateFull.status.mode).toBe('full');
    expect(lateFull.status.reason).toBe('on_power_overnight');
  });

  test('pacing controller caches probe results within WORK_RETRY_BASE_MS and refreshes after', async () => {
    let now = DAYTIME_MS;
    let probes = 0;
    let onPower = false;
    const ctrl = createPacingController({
      limits: DEFAULT_LIMITS,
      nowMs: () => now,
      probe: async () => {
        probes += 1;
        return {
          is_laptop: true,
          on_power: onPower,
          idle_ms: DEFAULT_LIMITS.LAPTOP_IDLE_THRESHOLD_MS,
        };
      },
    });
    expect((await ctrl.current()).status.mode).toBe('trickle');
    expect(probes).toBe(1);
    onPower = true;
    now += 1_000;
    expect((await ctrl.current()).status.mode).toBe('trickle');
    expect(probes).toBe(1);
    now += DEFAULT_LIMITS.WORK_RETRY_BASE_MS;
    expect((await ctrl.current()).status.mode).toBe('full');
    expect(probes).toBe(2);
  });
});
