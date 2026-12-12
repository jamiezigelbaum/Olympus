// Unlock, first-run passkey/phrase setup, and fresh-touch screens (Plan 11.11, R17, R18).

import { escapeHtml } from '../html.ts';
import type { UnlockStatusResponse } from '../types.ts';

export function sanitizeNextPath(raw: string | null | undefined): string {
  if (!raw) return '/';
  const trimmed = raw.trim();
  if (!trimmed.startsWith('/') || trimmed.startsWith('//') || trimmed.includes('\\')) {
    return '/';
  }
  return trimmed;
}

export function renderUnlockScreen(input: {
  readonly unlock: UnlockStatusResponse;
  readonly nextPath: string;
  readonly freshTouchMode?: boolean;
  readonly linkNotice?: string;
}): string {
  const safeNext = sanitizeNextPath(input.nextPath);
  const notice = input.linkNotice
    ? `<div class="panel warn"><p style="margin:0">${escapeHtml(input.linkNotice)}</p></div>`
    : '';

  // First-run setup (unclaimed dashboard)
  if (!input.unlock.claimed) {
    return `
      <h1 class="ptitle">Protect your Olympus dashboard</h1>
      <p class="pintro">
        Claim this dashboard with a passkey (Touch ID, Face ID, security key, or password manager) — one touch, nothing to type.
        If this browser cannot create a passkey, set a fallback unlock phrase instead.
      </p>
      ${notice}
      <div class="panel" data-unlock-next="${escapeHtml(safeNext)}">
        <h2 class="sect" style="margin-top:0">Option 1 — Passkey (recommended)</h2>
        <p class="pnote">Stored as a public key only. No agent and no model provider can perform your touch.</p>
        <div class="rowform">
          <input type="text" id="passkey-label" placeholder="Device label (e.g. MacBook Touch ID)" value="Owner passkey" autocomplete="off">
          <button class="btn primary" type="button" data-passkey-action="register">Create passkey</button>
          <span class="actmsg" data-passkey-msg role="status"></span>
        </div>
      </div>
      <details class="sheet">
        <summary>Option 2 — Use an unlock phrase instead</summary>
        <div class="sheet-body">
          <p class="pnote">Stored only as a salted slow hash (minimum 8 characters).</p>
          <form class="rowform" data-phrase-form="setup" data-unlock-next="${escapeHtml(safeNext)}">
            <input type="password" name="phrase" minlength="8" required placeholder="Choose an unlock phrase" autocomplete="new-password">
            <button class="btn" type="submit">Set unlock phrase</button>
            <span class="actmsg" data-phrase-msg role="status"></span>
          </form>
        </div>
      </details>
    `;
  }

  const isFresh = Boolean(input.freshTouchMode && input.unlock.unlocked);
  const hasPasskey = input.unlock.methods.includes('passkey');
  const hasPhrase = input.unlock.methods.includes('phrase');
  const heading = isFresh ? 'Confirm with a fresh touch' : 'Unlock Olympus';
  const intro = isFresh
    ? 'This action needs a recent confirmation from you before Olympus proceeds.'
    : 'A one-time link never unlocks by itself. Touch your passkey or enter your unlock phrase to continue.';
  const passkeyPurpose = isFresh ? 'fresh_touch' : 'authenticate';
  const phrasePurpose = isFresh ? 'fresh_touch' : 'authenticate';

  const passkeyCard = hasPasskey
    ? `<div class="panel" data-unlock-next="${escapeHtml(safeNext)}">
        <div class="rowform">
          <button class="btn primary" type="button" data-passkey-action="${passkeyPurpose}">
            ${isFresh ? 'Confirm with passkey' : 'Unlock with passkey'}
          </button>
          <span class="actmsg" data-passkey-msg role="status"></span>
        </div>
      </div>`
    : '';

  const phraseCard = hasPhrase
    ? `<div class="panel">
        <form class="rowform" data-phrase-form="${phrasePurpose}" data-unlock-next="${escapeHtml(safeNext)}">
          <input type="password" name="phrase" required placeholder="Enter unlock phrase" autocomplete="current-password">
          <button class="btn${hasPasskey ? '' : ' primary'}" type="submit">${
            isFresh ? 'Confirm with phrase' : 'Unlock'
          }</button>
          <span class="actmsg" data-phrase-msg role="status"></span>
        </form>
      </div>`
    : '';

  return `
    <h1 class="ptitle">${heading}</h1>
    <p class="pintro">${intro}</p>
    ${notice}
    ${passkeyCard}
    ${phraseCard}
  `;
}
