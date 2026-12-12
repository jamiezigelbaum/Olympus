// HTML escaping, formatting helpers, and shared Calm Field page shell for @olympus/dashboard.

import { LEVEL_PRIVATE, LEVEL_SECRET, LEVEL_SECURE } from '@olympus/memory-core';
import { DASHBOARD_CSS } from './theme.ts';
import type { DashboardTab, Level } from './types.ts';

const ESC_MAP: Readonly<Record<string, string>> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

export function escapeHtml(raw: string): string {
  return raw.replace(/[&<>"']/g, (ch) => ESC_MAP[ch] ?? ch);
}

export function formatCount(n: number): string {
  return Number.isFinite(n) ? n.toLocaleString('en-US') : '0';
}

export function formatRelativeTime(tsMs: number | null, nowMs: number): string {
  if (tsMs === null || !Number.isFinite(tsMs)) return 'Never';
  const diffSec = Math.max(0, Math.floor((nowMs - tsMs) / 1000));
  if (diffSec < 60) return 'Just now';
  const min = Math.floor(diffSec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  const days = Math.floor(hr / 24);
  if (days < 30) return `${days}d ago`;
  return new Date(tsMs).toISOString().slice(0, 10);
}

export function formatDateTime(tsMs: number | null): string {
  if (tsMs === null || !Number.isFinite(tsMs)) return '—';
  return new Date(tsMs).toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
}

const MS_PER_SEC = 1000; // number-ok: milliseconds in one second
const SEC_PER_MIN = 60; // number-ok: seconds in one minute
const MIN_PER_HR = 60; // number-ok: minutes in one hour
const HR_PER_DAY = 24; // number-ok: hours in one day
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHORT_UUID_LEN = 6; // number-ok: compact human-readable tag prefix for unnamed UUID imports

export function formatDurationMs(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms) || ms <= 0) return 'estimating…';
  const sec = Math.ceil(ms / MS_PER_SEC);
  if (sec < SEC_PER_MIN) return `~${sec}s remaining`;
  const min = Math.ceil(sec / SEC_PER_MIN);
  if (min < MIN_PER_HR) return `~${min}m remaining`;
  const hr = Math.floor(min / MIN_PER_HR);
  const remMin = min % MIN_PER_HR;
  if (hr < HR_PER_DAY) {
    return remMin > 0 ? `~${hr}h ${remMin}m remaining` : `~${hr}h remaining`;
  }
  const days = Math.floor(hr / HR_PER_DAY);
  const remHr = hr % HR_PER_DAY;
  return remHr > 0 ? `~${days}d ${remHr}h remaining` : `~${days}d remaining`;
}

export function formatAccountLabel(input: {
  readonly source: string;
  readonly part: string;
  readonly display_name: string;
}): string {
  let raw = (input.display_name || '').trim();
  const prefix = `${input.source}:`;
  if (raw.toLowerCase().startsWith(prefix.toLowerCase())) {
    raw = raw.slice(prefix.length).trim();
  }
  const dotPrefix = `${input.source}.`;
  if (raw.toLowerCase().startsWith(dotPrefix.toLowerCase())) {
    raw = raw.slice(dotPrefix.length).trim();
  }
  if (!raw) return formatSourceTitle(input.part || input.source);
  if (UUID_RE.test(raw)) {
    const partLabel = input.part ? formatSourceTitle(input.part) : 'Archive';
    return `Imported ${partLabel} · ${raw.slice(0, SHORT_UUID_LEN)}`;
  }
  return raw.replace(/_/g, ' ');
}

export function formatUsd(microusd: number): string {
  return `$${(microusd / 1_000_000).toFixed(4)}`;
}

export function formatSourceTitle(sourceId: string): string {
  return sourceId
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => (part.length <= 2 ? part.toUpperCase() : part[0]!.toUpperCase() + part.slice(1)))
    .join(' ');
}

export function tierName(level: Level | number): string {
  if (level >= LEVEL_SECRET) return 'Secret';
  if (level >= LEVEL_SECURE) return 'Confidential';
  if (level <= LEVEL_PRIVATE) return 'Internal';
  return 'Confidential';
}

export function tierPillClass(level: Level | number): string {
  if (level >= LEVEL_SECRET) return 'pill bad';
  if (level >= LEVEL_SECURE) return 'pill warn';
  return 'pill good';
}

export const DASHBOARD_SECURITY_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy':
    "default-src 'none'; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
});

const TABS: readonly { readonly id: DashboardTab; readonly label: string; readonly href: string }[] =
  [
    { id: 'home', label: 'Home', href: '/' },
    { id: 'sources', label: 'Sources', href: '/sources' },
    { id: 'privacy', label: 'Privacy', href: '/privacy' },
    { id: 'settings', label: 'Settings', href: '/settings' },
    { id: 'advanced', label: 'Advanced', href: '/advanced' },
  ];

export interface LayoutOptions {
  readonly title: string;
  readonly activeTab?: DashboardTab;
  readonly unlocked: boolean;
  readonly freshTouch?: boolean;
  readonly bodyHtml: string;
}

export function renderLayout(opts: LayoutOptions): string {
  const navLinks = TABS.map((t) => {
    const on = opts.activeTab === t.id;
    return `<a class="navtab${on ? ' on' : ''}"${on ? ' aria-current="page"' : ''} href="${t.href}">${t.label}</a>`;
  }).join('');

  const lockChip = opts.unlocked
    ? `<div class="navlock" data-state="unlocked"><span aria-hidden="true">🔓</span> Unlocked${
        opts.freshTouch ? ' · Fresh' : ''
      }<span class="navsep" aria-hidden="true">·</span><button class="navlockbtn" type="button" data-action="lock">Lock</button></div>`
    : '<a class="navlock" data-state="locked" href="/unlock" style="text-decoration:none"><span aria-hidden="true">🔒</span> Locked</a>';

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(opts.title)} — Olympus</title>
<style>${DASHBOARD_CSS}</style>
</head>
<body>
<div class="wrap">
  <header class="topnav">
    <a class="navbrand" href="/">Olympus</a>
    <nav class="navtabs" aria-label="Olympus">${navLinks}</nav>
    <span class="navgrow"></span>
    ${lockChip}
  </header>
  <div class="banner" id="global-banner" role="status" hidden>
    <span id="global-banner-text"></span>
    <span class="pbuttons">
      <button class="btn sm" type="button" id="global-undo-btn" hidden>Undo</button>
      <button class="btn sm" type="button" id="global-dismiss-btn">Dismiss</button>
    </span>
  </div>
  <main>
    ${opts.bodyHtml}
  </main>
</div>
<script src="/dashboard/app.js" defer></script>
</body>
</html>`;
}
