// CLI Milestone 1 Secure-text suppression and plain / --json formatters (Plan 11.11, R17).
import type { AnswerResult, ListResult, ReadResult, SearchResult } from '@olympus/memory-core';
import type { IngestResponse, ManageResult, StatusResponse } from '../../engine/api-types.ts';
import type { CliSetupResult } from './setup.ts';

export const CLI_SECURE_NOTICE =
  'This content is Secure. Approval from the command line arrives with the dashboard.';

export function sanitizeListForCli(res: ListResult): ListResult & { readonly cli_secure_notice?: string } {
  let redacted = (res.omitted_secure_count ?? 0) > 0;
  const items = res.items?.map((i) => (i.secure && i.preview !== null ? ((redacted = true), { ...i, preview: null }) : i));
  return { ...res, ...(items ? { items } : {}), ...(redacted ? { cli_secure_notice: CLI_SECURE_NOTICE } : {}) };
}

export function sanitizeReadForCli(res: ReadResult): ReadResult & { readonly cli_secure_notice?: string } {
  let redacted = Boolean(res.approval_required) || res.omitted_secure_count > 0;
  const items = res.items.map((i) => (i.secure ? ((redacted = true), { ...i, text: null, omitted_reason: 'secure_withheld' as const }) : i));
  const messages = res.messages?.map((m) =>
    m.secure ? ((redacted = true), { ...m, text: null, formatted_line: null, omitted_reason: 'secure_withheld' as const }) : m);
  return {
    ...res, items, ...(messages ? { messages } : {}),
    omitted_secure_count: Math.max(res.omitted_secure_count, items.filter((i) => i.secure).length),
    ...(redacted ? { cli_secure_notice: CLI_SECURE_NOTICE } : {}),
  };
}

export function sanitizeSearchForCli(res: SearchResult): SearchResult & { readonly cli_secure_notice?: string } {
  let redacted = false;
  const hits = res.hits.map((h) => {
    const replies_to = h.replies_to.map((r) => (r.secure && r.snippet !== null ? ((redacted = true), { ...r, snippet: null }) : r));
    return h.secure && h.snippet !== null ? ((redacted = true), { ...h, snippet: null, replies_to }) : { ...h, replies_to };
  });
  return { ...res, hits, ...(redacted ? { cli_secure_notice: CLI_SECURE_NOTICE } : {}) };
}

export function sanitizeAnswerForCli(res: AnswerResult): AnswerResult & { readonly cli_secure_notice?: string } {
  return res.secure || res.approval_required ? { ...res, answer: CLI_SECURE_NOTICE, cli_secure_notice: CLI_SECURE_NOTICE } : res;
}

export const formatJson = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;

export const formatSetupPlain = (res: CliSetupResult): string => [
  `Service file installed: ${res.service_path}`,
  `CLI token: ${res.token_created ? 'created' : 'existing'} (${res.token_path})`,
  `Engine: ${res.engine_reachable ? 'running' : 'starting'}`,
  `Dashboard: ${res.dashboard_url}`, '',
].join('\n');

export function formatStatusPlain(res: StatusResponse): string {
  const lines = [
    `Olympus ${res.engine_version}: ${res.summary_line}`,
    ...res.sources.map((s) => `  - ${s.display_name} (${s.source}/${s.part}): ${s.status}, ${s.item_count} items`),
  ];
  if (res.needs_you.length > 0) lines.push('Needs you:', ...res.needs_you.map((n) => `  * ${n.title}: ${n.detail}`));
  if (res.unapproved_limit_raises?.length) lines.push(`Unapproved limit raises ignored: ${res.unapproved_limit_raises.join(', ')}`);
  return `${lines.join('\n')}\n`;
}

export function formatDoctorPlain(res: Extract<ManageResult, { readonly action: 'doctor' }>): string {
  const lines = [res.summary, ...res.checks.map((c) => `[${c.status}] ${c.name}: ${c.message}`)];
  if (res.passkeys.length > 0) lines.push(`Passkeys: ${res.passkeys.map((p) => `${p.label} (${p.rp_id})`).join(', ')}`);
  return `${lines.join('\n')}\n`;
}

export function formatListPlain(res: ReturnType<typeof sanitizeListForCli>): string {
  const lines: string[] = [
    `list (${res.kind}): ${res.total_matching} matching`,
    ...(res.items ?? []).map((i) =>
      `  ${i.item_id} | ${i.source} | ${i.title ?? '(untitled)'}${i.secure ? ' [Secure]' : ''}${i.parent_item_id ? ` (parent ${i.parent_item_id})` : ''}${i.attachment_count > 0 ? ` [${i.attachment_count} attachment(s)]` : ''}`),
    ...(res.conversations ?? []).map((c) => `  ${c.conversation_id} | ${c.source} | ${c.title} (${c.item_count})`),
    ...(res.folders ?? []).map((f) => `  ${f.folder_id} | ${f.source} | ${f.name} (${f.item_count})`),
    ...(res.counts ?? []).map((b) => `  ${b.label}: ${b.count}`),
  ];
  if (res.next_cursor) lines.push(`next_cursor: ${res.next_cursor}`);
  if (res.cli_secure_notice) lines.push(res.cli_secure_notice);
  return `${lines.join('\n')}\n`;
}

export function formatReadPlain(res: ReturnType<typeof sanitizeReadForCli>): string {
  const lines: string[] = [];
  for (const item of res.items) {
    lines.push(`--- ${item.item_id}${item.title ? ` (${item.title})` : ''} [${item.source}] ---`);
    if (item.parent_item_id) lines.push(`Parent: ${item.parent_item_id}${item.parent_title ? ` (${item.parent_title})` : ''}`);
    if (item.attachments.length > 0) lines.push(`Attachments: ${item.attachments.map((a) => `${a.item_id}:${a.title ?? a.media_kind}`).join(', ')}`);
    lines.push(item.secure ? CLI_SECURE_NOTICE : item.text !== null ? item.text : item.exact_text_url ? `Exact text link: ${item.exact_text_url}` : `(${item.omitted_reason ?? 'empty'})`);
  }
  for (const m of res.messages ?? []) {
    lines.push(m.secure ? `[${m.sender.display_name}] ${CLI_SECURE_NOTICE}` : (m.formatted_line ?? `${m.sender.display_name}: ${m.text ?? ''}`));
  }
  if (res.next_cursor) lines.push(`next_cursor: ${res.next_cursor}`);
  if (res.cli_secure_notice && lines.every((l) => !l.includes(CLI_SECURE_NOTICE))) lines.push(res.cli_secure_notice);
  return `${lines.join('\n')}\n`;
}

export function formatSearchPlain(res: ReturnType<typeof sanitizeSearchForCli>): string {
  const lines = [
    `search: ${res.hits.length} hit(s) (${res.total_matching} total${res.pool_capped ? ', pool capped' : ''})`,
    ...res.hits.map((h) => `  ${h.item_id} | ${h.source} | ${h.title ?? '(untitled)'}${h.secure ? ` [Secure] — ${CLI_SECURE_NOTICE}` : h.snippet ? ` — ${h.snippet}` : ''}`),
  ];
  if (res.next_cursor) lines.push(`next_cursor: ${res.next_cursor}`);
  return `${lines.join('\n')}\n`;
}

export function formatAnswerPlain(res: ReturnType<typeof sanitizeAnswerForCli>): string {
  const lines = [res.answer];
  if (!res.secure && res.citations.length > 0) {
    lines.push(`Citations: ${res.citations.map((c) => `${c.item_id}${c.title ? ` (${c.title})` : ''}`).join(', ')}`);
  }
  lines.push(`Model: ${res.model_used} (${res.coverage.items_considered} item(s) considered)`);
  return `${lines.join('\n')}\n`;
}

export const formatImportPlain = (res: IngestResponse): string => [
  `Imported: ${res.accepted} accepted (${res.created} created, ${res.updated} updated, ${res.rejected} rejected)`,
  ...(res.errors ?? []).map((e) => `  error ${e.external_id}: ${e.message}`), '',
].join('\n');
