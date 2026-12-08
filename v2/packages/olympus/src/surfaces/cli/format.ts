// Plain-text and JSON output formatters for the local CLI (Plan 11.11, R17, Amendment 9).
// Pure presentation only: never scrubs or mutates engine responses (the gate owns privacy).
import type {
  AnswerResult,
  DisambiguationCandidate,
  ListResult,
  ReadResult,
  SearchHit,
  SearchResult,
} from '@olympus/memory-core';
import type { IngestResponse, ManageResult, StatusResponse } from '../../engine/api-types.ts';
import type { CliSetupResult } from './setup.ts';

export const CLI_SECURE_NOTICE =
  'Secure, needs your approval. Approval from the command line arrives with the dashboard.';

const isWithheldSearchHit = (hit: SearchHit): boolean =>
  (hit as { readonly content_withheld?: unknown }).content_withheld === true ||
  (hit.secure && hit.snippet === null);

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
  const lines = [
    res.summary,
    ...res.checks.map((c) => `[${c.status}] ${c.name}: ${c.message}`),
  ];
  if (res.passkeys.length > 0) {
    lines.push(`Passkeys: ${res.passkeys.map((p) => `${p.label} (${p.rp_id})`).join(', ')}`);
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
    if (item.secure && item.preview === null) {
      hasWithheldSecure = true;
    }
  }
  for (const conv of res.conversations ?? []) {
    lines.push(`  ${conv.conversation_id} | ${conv.source} | ${conv.title} (${conv.item_count})`);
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
    if (item.omitted_reason === 'secure_withheld' || (item.secure && item.text === null)) {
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
    if (
      msg.omitted_reason === 'secure_withheld' ||
      (msg.secure && msg.text === null && msg.formatted_line === null)
    ) {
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
  const lines = [
    `search: ${res.hits.length} hit(s) (${res.total_matching} total${capped})`,
  ];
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
    lines.push(
      `Omitted Secure items: ${res.coverage.omitted_secure_count} (${CLI_SECURE_NOTICE})`,
    );
  }
  lines.push(`Model: ${res.model_used} (${res.coverage.items_considered} item(s) considered)`);
  return `${lines.join('\n')}\n`;
}

export function formatImportPlain(res: IngestResponse): string {
  return [
    `Imported: ${res.accepted} accepted (${res.created} created, ${res.updated} updated, ${res.rejected} rejected)`,
    ...(res.errors ?? []).map((e) => `  error ${e.external_id}: ${e.message}`),
    '',
  ].join('\n');
}
