// Plain-text and JSON output formatters for the local CLI (Plan 11.11, R17, Amendment 9).
// One output gate enforces Milestone 1 CLI Secure withholding across plain and --json modes.
import {
  LEVEL_SECURE,
  type AnswerResult,
  type DisambiguationCandidate,
  type ListResult,
  type ReadResult,
  type SearchHit,
  type SearchResult,
} from '@olympus/memory-core';
import type { ManageResult, StatusResponse } from '../../engine/api-types.ts';
import type { CliSetupError, CliSetupResult } from './setup.ts';

export const CLI_SECURE_NOTICE =
  'Confidential, needs your approval. Approval from the command line arrives with the dashboard.';

const SECURE_TEXT_KEYS = new Set([
  'answer',
  'body_text',
  'content',
  'formatted_line',
  'preview',
  'snippet',
  'text',
]);

const isSecureLevel = (value: unknown): boolean =>
  (typeof value === 'number' && value >= LEVEL_SECURE) || value === 'Secure' || value === 'Secret';

const isSecureRecord = (rec: Readonly<Record<string, unknown>>): boolean =>
  rec.secure === true ||
  rec.content_withheld === true ||
  rec.omitted_reason === 'secure_withheld' ||
  isSecureLevel(rec.tier) ||
  isSecureLevel(rec.level);

export function withholdSecureForCli<T>(value: T): T {
  const walk = (node: unknown): { readonly value: unknown; readonly withheld: boolean } => {
    if (Array.isArray(node)) {
      let anyWithheld = false;
      const mapped = node.map((entry) => {
        const next = walk(entry);
        if (next.withheld) {
          anyWithheld = true;
        }
        return next.value;
      });
      return { value: mapped, withheld: anyWithheld };
    }
    if (typeof node !== 'object' || node === null) {
      return { value: node, withheld: false };
    }
    const rec = node as Record<string, unknown>;
    const selfSecure = isSecureRecord(rec);
    let anyWithheld = selfSecure;
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(rec)) {
      if (selfSecure && SECURE_TEXT_KEYS.has(key)) {
        out[key] = CLI_SECURE_NOTICE;
        continue;
      }
      if (selfSecure && (key === 'heading' || key === 'exact_text_url')) {
        out[key] = null;
        continue;
      }
      if (key === 'secure_marker') {
        continue;
      }
      const next = walk(val);
      if (next.withheld) {
        anyWithheld = true;
      }
      out[key] = next.value;
    }
    if (selfSecure && ('omitted_reason' in rec || 'verbatim' in rec || 'formatted_line' in rec)) {
      out.omitted_reason = 'secure_withheld';
    }
    if (!anyWithheld && 'secure_marker' in rec) {
      out.secure_marker = rec.secure_marker;
    }
    return { value: out, withheld: anyWithheld };
  };
  return walk(value).value as T;
}

export function formatCliOutput<T>(
  data: T,
  asJson: boolean,
  formatPlain: (value: T) => string,
): { readonly exitCode: 0; readonly stdout: string; readonly stderr: '' } {
  const safe = withholdSecureForCli(data);
  return {
    exitCode: 0,
    stdout: asJson ? formatJson(safe) : formatPlain(safe),
    stderr: '',
  };
}

const isWithheldSearchHit = (hit: SearchHit): boolean =>
  (hit as { readonly content_withheld?: unknown }).content_withheld === true ||
  hit.secure ||
  hit.snippet === CLI_SECURE_NOTICE;

function formatCandidates(candidates?: readonly DisambiguationCandidate[]): string[] {
  if (!candidates || candidates.length === 0) {
    return [];
  }
  return [
    'Candidates:',
    ...candidates.map((c) => {
      const src = c.source ? ` (${c.source})` : '';
      const detail = c.detail ? ` — ${c.detail}` : '';
      return `  [${c.kind}] ${c.id} | ${c.title}${src}${detail}`;
    }),
  ];
}

export function formatJson(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

export function formatSetupPlain(res: CliSetupResult): string {
  return [
    `Service file installed: ${res.service_path}`,
    `CLI token: ${res.token_created ? 'created' : 'existing'} (${res.token_path})`,
    `Engine: ${res.engine_reachable ? 'running' : 'starting'}${res.authenticated ? ' (authenticated)' : ''}`,
    `Dashboard: ${res.dashboard_url}`,
    '',
  ].join('\n');
}

export function formatSetupErrorPlain(err: CliSetupError): string {
  const lines: string[] = [err.message];
  if (err.created.length > 0) {
    lines.push('Paths where this run created entries:');
    for (const entry of err.created) {
      lines.push(`  ${entry.path}${entry.complete ? '' : ' (unfinished)'}`);
    }
    lines.push(
      'Entries created by setup were left in place. A second run stops at any unfinished file while it is there.',
    );
  }
  return `${lines.join('\n')}\n`;
}

export function formatStatusPlain(res: StatusResponse): string {
  const lines = [
    `Olympus ${res.engine_version}: ${res.summary_line}`,
    ...res.sources.map(
      (s) => `  - ${s.display_name} (${s.source}/${s.part}): ${s.status}, ${s.item_count} items`,
    ),
  ];
  if (res.needs_you.length > 0) {
    lines.push('Needs you:');
    for (const item of res.needs_you) {
      lines.push(`  * ${item.title}: ${item.detail}`);
    }
  }
  if (res.unapproved_limit_raises && res.unapproved_limit_raises.length > 0) {
    lines.push(`Unapproved limit raises ignored: ${res.unapproved_limit_raises.join(', ')}`);
  }
  return `${lines.join('\n')}\n`;
}

export function formatDoctorPlain(
  res: Extract<ManageResult, { readonly action: 'doctor' }>,
): string {
  const lines = [res.summary, ...res.checks.map((c) => `[${c.status}] ${c.name}: ${c.message}`)];
  if (res.passkeys.length > 0) {
    lines.push(`Passkeys: ${res.passkeys.map((p) => `${p.label} (${p.rp_id})`).join(', ')}`);
  }
  if (res.ingestion) {
    const ing = res.ingestion;
    lines.push(
      '',
      `Ingestion audit (${ing.total_live_items} live non-Secret items, balanced=${ing.accounting_balanced}):`,
      `  ready=${ing.by_status.ready} pending=${ing.by_status.pending} skipped=${ing.by_status.skipped} failed=${ing.by_status.failed} parked=${ing.parked_failure_count}`,
    );
    if (ing.by_source.length > 0) {
      lines.push('  By source:');
      for (const s of ing.by_source) {
        lines.push(
          `    ${s.source}: total=${s.total} ready=${s.ready} pending=${s.pending} skipped=${s.skipped} failed=${s.failed} parked=${s.parked}`,
        );
      }
    }
    if (ing.skip_reasons.length > 0) {
      lines.push('  Skip reasons (top 15):');
      for (const b of ing.skip_reasons.slice(0, 15)) {
        lines.push(
          `    ${b.reason ?? '<none>'} | ${b.source} | ${b.media_kind} | orig=${b.has_original ? 'yes' : 'no'} : ${b.count}`,
        );
      }
    }
    if (ing.failure_reasons.length > 0) {
      lines.push('  Failure reasons (top 15):');
      for (const b of ing.failure_reasons.slice(0, 15)) {
        lines.push(
          `    ${b.reason ?? '<none>'} | ${b.source} | ${b.media_kind} | orig=${b.has_original ? 'yes' : 'no'} : ${b.count}`,
        );
      }
    }
    if (ing.parked_failures.length > 0) {
      lines.push('  Parked work_failures:');
      for (const b of ing.parked_failures) {
        lines.push(
          `    ${b.stage}/${b.last_error} | ${b.source} | ${b.media_kind} (max_requeue=${b.max_requeue_count}) : ${b.count}`,
        );
      }
    }
    lines.push(
      `  Reconciler: version=${ing.reconcile_state.reconciler_version} extractor=${ing.reconcile_state.extractor_version || '(none)'}` +
        (ing.reconcile_state.last_reconciled_at
          ? ` last=${new Date(ing.reconcile_state.last_reconciled_at).toISOString()}`
          : ''),
    );
  }
  return `${lines.join('\n')}\n`;
}

export function formatListPlain(res: ListResult): string {
  const lines: string[] = [`list (${res.kind}): ${res.total_matching} matching`];
  let hasWithheldSecure = (res.omitted_secure_count ?? 0) > 0;
  for (const item of res.items ?? []) {
    const secureTag = item.secure ? ' [Secure]' : '';
    const parentTag = item.parent_item_id ? ` (parent ${item.parent_item_id})` : '';
    const attTag = item.attachment_count > 0 ? ` [${item.attachment_count} attachment(s)]` : '';
    lines.push(
      `  ${item.item_id} | ${item.source} | ${item.title ?? '(untitled)'}${secureTag}${parentTag}${attTag}`,
    );
    if (item.secure || item.preview === CLI_SECURE_NOTICE) {
      hasWithheldSecure = true;
    }
  }
  for (const conv of res.conversations ?? []) {
    const partSuffix =
      conv.participant_count !== undefined
        ? `, ${conv.participant_count} member${conv.participant_count === 1 ? '' : 's'}${conv.roster_complete === false ? ' (partial)' : ''}`
        : '';
    lines.push(
      `  ${conv.conversation_id} | ${conv.source} | ${conv.title} (${conv.item_count}${partSuffix})`,
    );
    if (conv.participants && conv.participants.length > 0) {
      const names = conv.participants
        .map((p) => (p.role !== 'member' ? `${p.display_name} (${p.role})` : p.display_name))
        .join(', ');
      lines.push(`    Members: ${names}${conv.participants_truncated ? ' …' : ''}`);
    }
  }
  for (const part of res.participants ?? []) {
    const roleTag = part.role !== 'member' ? ` [${part.role}]` : '';
    const joinedTag =
      typeof part.joined_at === 'number'
        ? ` joined ${new Date(part.joined_at).toISOString().slice(0, 10)}`
        : '';
    lines.push(`  ${part.person_id} | ${part.display_name}${roleTag}${joinedTag}`);
  }
  for (const folder of res.folders ?? []) {
    lines.push(`  ${folder.folder_id} | ${folder.source} | ${folder.name} (${folder.item_count})`);
  }
  for (const bucket of res.counts ?? []) {
    lines.push(`  ${bucket.label}: ${bucket.count}`);
  }
  lines.push(...formatCandidates(res.candidates));
  if (res.next_cursor) {
    lines.push(`next_cursor: ${res.next_cursor}`);
  }
  if (hasWithheldSecure) {
    lines.push(CLI_SECURE_NOTICE);
  }
  return `${lines.join('\n')}\n`;
}

export function formatReadPlain(res: ReadResult): string {
  const lines: string[] = [];
  if (res.approval_required) {
    lines.push(res.approval_required.summary);
  }
  for (const item of res.items) {
    const titlePart = item.title ? ` (${item.title})` : '';
    lines.push(`--- ${item.item_id}${titlePart} [${item.source}] ---`);
    if (item.parent_item_id) {
      const parentTitle = item.parent_title ? ` (${item.parent_title})` : '';
      lines.push(`Parent: ${item.parent_item_id}${parentTitle}`);
    }
    if (item.attachments.length > 0) {
      const attList = item.attachments
        .map((a) => `${a.item_id}:${a.title ?? a.media_kind}`)
        .join(', ');
      lines.push(`Attachments: ${attList}`);
    }
    if (
      item.omitted_reason === 'secure_withheld' ||
      item.secure ||
      item.text === CLI_SECURE_NOTICE
    ) {
      lines.push(CLI_SECURE_NOTICE);
    } else if (item.text !== null) {
      lines.push(item.text);
    } else if (item.exact_text_url) {
      lines.push(`Exact text link: ${item.exact_text_url}`);
    } else {
      lines.push(`(${item.omitted_reason ?? 'empty'})`);
    }
  }
  for (const msg of res.messages ?? []) {
    if (msg.omitted_reason === 'secure_withheld' || msg.secure || msg.text === CLI_SECURE_NOTICE) {
      lines.push(`[${msg.sender.display_name}] ${CLI_SECURE_NOTICE}`);
    } else {
      lines.push(msg.formatted_line ?? `${msg.sender.display_name}: ${msg.text ?? ''}`);
    }
  }
  if (res.next_cursor) {
    lines.push(`next_cursor: ${res.next_cursor}`);
  }
  const hasSecureWithhold = Boolean(res.approval_required) || res.omitted_secure_count > 0;
  if (hasSecureWithhold && lines.every((l) => !l.includes(CLI_SECURE_NOTICE))) {
    lines.push(CLI_SECURE_NOTICE);
  }
  return `${lines.join('\n')}\n`;
}

export function formatSearchPlain(res: SearchResult): string {
  const capped = res.pool_capped ? ', pool capped' : '';
  const lines = [`search: ${res.hits.length} hit(s) (${res.total_matching} total${capped})`];
  for (const hit of res.hits) {
    const title = hit.title ?? '(untitled)';
    if (isWithheldSearchHit(hit)) {
      lines.push(`  ${hit.item_id} | ${hit.source} | ${title} — ${CLI_SECURE_NOTICE}`);
    } else {
      const snippet = hit.snippet ? ` — ${hit.snippet}` : '';
      lines.push(`  ${hit.item_id} | ${hit.source} | ${title}${snippet}`);
    }
  }
  lines.push(...formatCandidates(res.candidates));
  if (res.next_cursor) {
    lines.push(`next_cursor: ${res.next_cursor}`);
  }
  return `${lines.join('\n')}\n`;
}

export function formatManagePlain(res: ManageResult, sessionId?: string): string {
  const approval = 'approval_required' in res ? res.approval_required : undefined;
  if (approval) {
    const lines = [
      `Owner approval required: ${approval.summary}`,
      `Approve in dashboard: ${approval.approval_url}`,
      `Approval ID: ${approval.approval_id}`,
    ];
    if (sessionId) {
      lines.push(`After approving, re-run with: --session-id ${sessionId}`);
    }
    return `${lines.join('\n')}\n`;
  }
  const lines = [res.summary];
  if ('candidates' in res && Array.isArray(res.candidates) && res.candidates.length > 0) {
    lines.push(...formatCandidates(res.candidates));
  }
  return `${lines.join('\n')}\n`;
}

export function formatAnswerPlain(res: AnswerResult): string {
  const lines: string[] = [];
  if (res.approval_required) {
    lines.push(res.approval_required.summary);
    lines.push(CLI_SECURE_NOTICE);
  } else if (res.answer.length > 0) {
    lines.push(res.answer);
  } else if (res.secure || (res.coverage.omitted_secure_count ?? 0) > 0) {
    lines.push(CLI_SECURE_NOTICE);
  }
  if (res.citations.length > 0) {
    const cites = res.citations
      .map((c) => `${c.item_id}${c.title ? ` (${c.title})` : ''}`)
      .join(', ');
    lines.push(`Citations: ${cites}`);
  }
  if ((res.coverage.omitted_secure_count ?? 0) > 0) {
    lines.push(`Omitted Secure items: ${res.coverage.omitted_secure_count} (${CLI_SECURE_NOTICE})`);
  }
  lines.push(`Model: ${res.model_used} (${res.coverage.items_considered} item(s) considered)`);
  return `${lines.join('\n')}\n`;
}
