/**
 * M0 test 3, check 3: what a plugin Gateway service gets from
 * `ctx.getCron().list()`, and whether an edit of one test job's message shows
 * up as a changed message and a changed `updatedAtMs`.
 *
 * Writes numbers and booleans only (message lengths, never text; no ids).
 * Enabled by the probe plugin's `cronProbe` config; off by default.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export interface CronProbeConfig {
  outPath: string;
  /** Name of a harmless test job whose message the probe edits once. */
  editJobName?: string;
  /** Wait before listing, so the scheduler is up. */
  delayMs?: number;
}

interface CronJobLike {
  id?: unknown;
  name?: unknown;
  payload?: { kind?: unknown; text?: unknown; message?: unknown } & Record<string, unknown>;
  updatedAtMs?: unknown;
}

interface CronServiceLike {
  list(opts?: { includeDisabled?: boolean }): Promise<CronJobLike[]>;
  update?(id: string, patch: Record<string, unknown>): Promise<unknown>;
}

const PAYLOAD_KINDS = ['agentTurn', 'systemEvent', 'message', 'text'] as const;

function messageOf(job: CronJobLike): string | null {
  const p = job.payload;
  if (!p || typeof p !== 'object') return null;
  if (typeof p.message === 'string') return p.message;
  if (typeof p.text === 'string') return p.text;
  return null;
}

function describeJob(job: CronJobLike) {
  const msg = messageOf(job);
  const kind = job.payload && typeof job.payload.kind === 'string' ? job.payload.kind : null;
  return {
    id_present: typeof job.id === 'string' && job.id.length > 0,
    payload_present: Boolean(job.payload && typeof job.payload === 'object'),
    payload_message_field_present: Boolean(job.payload && typeof job.payload.message === 'string'),
    payload_text_field_present: Boolean(job.payload && typeof job.payload.text === 'string'),
    message_length: msg === null ? null : msg.length,
    payload_kind: kind && (PAYLOAD_KINDS as readonly string[]).includes(kind) ? kind : kind ? 'other' : null,
    updated_at_ms_present: typeof job.updatedAtMs === 'number',
    is_edit_target: false,
  };
}

function errorCode(err: unknown): string {
  const name = err instanceof Error ? err.name : typeof err;
  return /^[A-Za-z]{1,30}$/.test(name) ? name : 'error';
}

export async function runCronProbe(
  getCron: (() => CronServiceLike | undefined) | undefined,
  cfg: CronProbeConfig,
): Promise<void> {
  const out: Record<string, unknown> = {
    test: '3-getcron',
    get_cron_function_present: typeof getCron === 'function',
    get_cron_returned_service: false,
    list_ok: false,
    list_error: null,
    jobs_listed: 0,
    jobs: [] as unknown[],
    edit: { attempted: false, target_found: false, update_ok: false, update_error: null, message_changed: null, message_length_before: null, message_length_after: null, updated_at_changed: null },
  };
  const write = () => {
    mkdirSync(dirname(cfg.outPath), { recursive: true, mode: 0o700 });
    writeFileSync(cfg.outPath, JSON.stringify(out, null, 2) + '\n', { mode: 0o600 });
  };
  try {
    const cron = typeof getCron === 'function' ? getCron() : undefined;
    out.get_cron_returned_service = Boolean(cron);
    if (!cron) return;
    let jobs: CronJobLike[];
    try {
      jobs = await cron.list({ includeDisabled: true });
      out.list_ok = Array.isArray(jobs);
    } catch (err) {
      out.list_error = errorCode(err);
      return;
    }
    out.jobs_listed = jobs.length;
    const described = jobs.map((j) => {
      const d = describeJob(j);
      d.is_edit_target = Boolean(cfg.editJobName && j.name === cfg.editJobName);
      return d;
    });
    out.jobs = described;

    const edit = out.edit as Record<string, unknown>;
    const target = cfg.editJobName ? jobs.find((j) => j.name === cfg.editJobName) : undefined;
    if (!cfg.editJobName) return;
    edit.attempted = true;
    edit.target_found = Boolean(target && typeof target.id === 'string');
    if (!target || typeof target.id !== 'string' || typeof cron.update !== 'function') return;
    const before = messageOf(target);
    edit.message_length_before = before === null ? null : before.length;
    const nextText = `${before ?? ''} (edited by m0 getcron check)`;
    const kind = target.payload && typeof target.payload.kind === 'string' ? target.payload.kind : 'agentTurn';
    try {
      // Field name on this OpenClaw is payload.text; send message too where the host uses it.
      const payload: Record<string, unknown> = { kind, text: nextText };
      if (target.payload && typeof target.payload.message === 'string') payload.message = nextText;
      await cron.update(target.id, { payload });
      edit.update_ok = true;
    } catch (err) {
      edit.update_error = errorCode(err);
      return;
    }
    // Let a 1 ms clock tick pass, then read back.
    await new Promise((r) => setTimeout(r, 50));
    const after = (await cron.list({ includeDisabled: true })).find((j) => j.id === target.id);
    const afterMsg = after ? messageOf(after) : null;
    edit.message_length_after = afterMsg === null ? null : afterMsg.length;
    edit.message_changed = after ? afterMsg !== before && afterMsg === nextText : null;
    edit.updated_at_changed = after
      ? typeof after.updatedAtMs === 'number' && after.updatedAtMs !== target.updatedAtMs
      : null;
  } finally {
    write();
  }
}
