// Shared Privacy navigation and inline privacy-tier <select> renderer
// used across Sources pickers, Your items, and People screens.

import { LEVEL_PRIVATE, LEVEL_SECRET, LEVEL_SECURE } from '@olympus/memory-core';
import { escapeHtml } from '../html.ts';
import type { OwnerRule } from '../types.ts';

export type PrivacySubTab = 'rules' | 'items' | 'audit' | 'people';

export function renderPrivacyNav(active: PrivacySubTab): string {
  const tabs: readonly [PrivacySubTab, string][] = [
    ['rules', 'Rules'],
    ['items', 'Your items'],
    ['people', 'People'],
    ['audit', 'Activity'],
  ];
  return `<div class="subtabs">
    ${tabs
      .map(
        ([id, label]) =>
          `<a class="subtab${active === id ? ' on' : ''}" href="/privacy?tab=${id}">${label}</a>`,
      )
      .join('')}
  </div>`;
}

export interface PrivacySelectInput {
  readonly targetKind: 'account' | 'conversation' | 'folder' | 'item' | 'person';
  readonly targetId: string;
  readonly currentRule?: OwnerRule;
  readonly ariaLabel: string;
  readonly defaultLabel?: string;
  readonly prefix?: string;
  readonly trackPrevVal?: boolean;
}

export function renderPrivacyOptions(
  currentVal: string,
  opts?: { readonly defaultLabel?: string; readonly prefix?: string },
): string {
  const pfx = opts?.prefix ?? '';
  return [
    ['default', opts?.defaultLabel ?? `${pfx}Auto`],
    [String(LEVEL_PRIVATE), `${pfx}Internal`],
    [String(LEVEL_SECURE), `${pfx}Confidential`],
    [String(LEVEL_SECRET), `${pfx}Secret`],
  ]
    .map(
      ([val, text]) =>
        `<option value="${val}"${val === currentVal ? ' selected' : ''}>${text}</option>`,
    )
    .join('');
}

export function renderPrivacySelect(input: PrivacySelectInput): string {
  const currentVal =
    input.currentRule && input.currentRule.tier !== null
      ? String(input.currentRule.tier)
      : 'default';
  const ruleIdAttr = input.currentRule ? ` data-rule-id="${escapeHtml(input.currentRule.id)}"` : '';
  const prevValAttr = input.trackPrevVal ? `\n    data-prev-val="${escapeHtml(currentVal)}"` : '';
  const opts = renderPrivacyOptions(currentVal, {
    defaultLabel: input.defaultLabel,
    prefix: input.prefix,
  });

  return `<select class="compact-select" aria-label="${escapeHtml(input.ariaLabel)}" data-privacy-select${prevValAttr}
    data-target-kind="${escapeHtml(input.targetKind)}"
    data-target-id="${escapeHtml(input.targetId)}"${ruleIdAttr}>${opts}</select>`;
}
