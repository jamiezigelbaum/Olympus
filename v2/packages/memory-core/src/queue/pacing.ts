// Laptop 2-check / 2-speed background indexing policy (Plan §3.2, M4, R43):
// Check 1: power (desktop/server with no battery -> always full; laptop checks AC vs battery).
// Check 2: idle >= LAPTOP_IDLE_THRESHOLD_MS or overnight (23:00-06:59 local time).
// Speed 1 ('full'): JUDGE_BATCH_SIZE with no inter-batch pause.
// Speed 2 ('trickle'): LAPTOP_TRICKLE_CONCURRENCY with interruptible yield between batches.

import { execFile } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { HostPacingSample, QueuePacingStatus } from '../contracts/queue.ts';
import type { Limits } from '../limits.ts';

const OVERNIGHT_START_HOUR = 23; // number-ok: local hour (23:00) when overnight full speed starts
const OVERNIGHT_END_HOUR = 7; // number-ok: local hour (07:00) when overnight full speed ends
const NS_PER_MS = 1_000_000; // number-ok: nanoseconds per millisecond (macOS HIDIdleTime)
const PROBE_CMD_TIMEOUT_MS = 2_000; // number-ok: bounded OS power/idle probe timeout
const LINUX_POWER_DIR = '/sys/class/power_supply';

export interface PacingDecision {
  readonly status: QueuePacingStatus;
  readonly batchLimit: number;
  readonly pauseMs: number;
}

export function isOvernightHour(nowMs: number): boolean {
  const hour = new Date(nowMs).getHours();
  return hour >= OVERNIGHT_START_HOUR || hour < OVERNIGHT_END_HOUR;
}

export function resolveIndexingPacing(
  sample: HostPacingSample,
  limits: Limits,
  nowMs: number,
): PacingDecision {
  const fullBatch = Math.max(1, limits.JUDGE_BATCH_SIZE);
  const trickleBatch = Math.max(1, Math.min(fullBatch, limits.LAPTOP_TRICKLE_CONCURRENCY));
  if (!sample.is_laptop) {
    return {
      status: {
        mode: 'full',
        reason: 'desktop_or_server',
        is_laptop: false,
        on_power: true,
        idle_ms: sample.idle_ms,
      },
      batchLimit: fullBatch,
      pauseMs: 0,
    };
  }
  if (!sample.on_power) {
    return {
      status: {
        mode: 'trickle',
        reason: 'on_battery',
        is_laptop: true,
        on_power: false,
        idle_ms: sample.idle_ms,
      },
      batchLimit: trickleBatch,
      pauseMs: limits.LOCAL_MODEL_START_POLL_MS,
    };
  }
  if (isOvernightHour(nowMs)) {
    return {
      status: {
        mode: 'full',
        reason: 'on_power_overnight',
        is_laptop: true,
        on_power: true,
        idle_ms: sample.idle_ms,
      },
      batchLimit: fullBatch,
      pauseMs: 0,
    };
  }
  if (sample.idle_ms !== null && sample.idle_ms >= limits.LAPTOP_IDLE_THRESHOLD_MS) {
    return {
      status: {
        mode: 'full',
        reason: 'on_power_idle',
        is_laptop: true,
        on_power: true,
        idle_ms: sample.idle_ms,
      },
      batchLimit: fullBatch,
      pauseMs: 0,
    };
  }
  return {
    status: {
      mode: 'trickle',
      reason: 'laptop_in_use',
      is_laptop: true,
      on_power: true,
      idle_ms: sample.idle_ms,
    },
    batchLimit: trickleBatch,
    pauseMs: limits.LOCAL_MODEL_START_POLL_MS,
  };
}

function execText(cmd: string, args: readonly string[]): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(cmd, [...args], { timeout: PROBE_CMD_TIMEOUT_MS }, (err, stdout) => {
      resolve(err ? null : stdout);
    });
  });
}

function readTrimmed(path: string): string | null {
  try {
    return readFileSync(path, 'utf8').trim();
  } catch {
    return null;
  }
}

export async function probeHostPacing(
  platform: NodeJS.Platform = process.platform,
): Promise<HostPacingSample> {
  if (platform === 'darwin') {
    const [batt, ioreg] = await Promise.all([
      execText('pmset', ['-g', 'batt']),
      execText('ioreg', ['-c', 'IOHIDSystem']),
    ]);
    const isLaptop = Boolean(batt && /InternalBattery/i.test(batt));
    const onPower = !batt || /AC Power/i.test(batt);
    const idleMatch = ioreg ? /"HIDIdleTime"\s*=\s*(\d+)/.exec(ioreg) : null;
    const idleMs = idleMatch ? Math.floor(Number(idleMatch[1]) / NS_PER_MS) : null;
    return { is_laptop: isLaptop, on_power: onPower, idle_ms: idleMs };
  }
  if (platform === 'linux') {
    let entries: string[] = [];
    try {
      entries = readdirSync(LINUX_POWER_DIR);
    } catch {
      return { is_laptop: false, on_power: true, idle_ms: null };
    }
    let hasBattery = false;
    let acOnline: boolean | null = null;
    let batDischarging = false;
    for (const name of entries) {
      const dir = join(LINUX_POWER_DIR, name);
      const kind = readTrimmed(join(dir, 'type'));
      if (kind === 'Battery') {
        hasBattery = true;
        if (readTrimmed(join(dir, 'status')) === 'Discharging') batDischarging = true;
      } else if (kind === 'Mains') {
        if (readTrimmed(join(dir, 'online')) === '1') acOnline = true;
        else if (acOnline === null) acOnline = false;
      }
    }
    if (!hasBattery) return { is_laptop: false, on_power: true, idle_ms: null };
    const idleOut = await execText('xprintidle', []);
    const parsedIdle = idleOut ? Number(idleOut.trim()) : Number.NaN;
    const idleMs = Number.isFinite(parsedIdle) && parsedIdle >= 0 ? parsedIdle : null;
    return {
      is_laptop: true,
      on_power: acOnline !== null ? acOnline : !batDischarging,
      idle_ms: idleMs,
    };
  }
  return { is_laptop: false, on_power: true, idle_ms: null };
}

export function createPacingController(options: {
  readonly limits: Limits;
  readonly nowMs: () => number;
  readonly probe?: () => Promise<HostPacingSample>;
}) {
  const probe = options.probe ?? probeHostPacing;
  let cachedAt = -1;
  let cached: PacingDecision | null = null;

  return {
    async current(): Promise<PacingDecision> {
      const now = options.nowMs();
      if (cached && cachedAt >= 0 && now - cachedAt < options.limits.WORK_RETRY_BASE_MS) {
        return cached;
      }
      const sample = await probe().catch(
        (): HostPacingSample => ({ is_laptop: false, on_power: true, idle_ms: null }),
      );
      cached = resolveIndexingPacing(sample, options.limits, now);
      cachedAt = now;
      return cached;
    },
    lastStatus(): QueuePacingStatus | undefined {
      return cached?.status;
    },
  };
}
