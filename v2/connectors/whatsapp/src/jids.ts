import type { ConversationKind, IdentityNameSource, NormalizedSenderFact, NormalizedSenderIdentity } from '@olympus/memory-core';

const JID_LIKE_RE = /@(?:s\.whatsapp\.net|lid|g\.us|c\.us|broadcast|newsletter)$/i;
const DIGITS_RE = /^\d+$/;
const LAST_FOUR_RE = /\d{1,4}$/;

export interface SenderEventFields {
  readonly chat_jid?: string; readonly sender_jid?: string;
  readonly sender_phone_jid?: string; readonly sender_alt_jid?: string; readonly sender_lid?: string;
  readonly sender_name?: string; readonly sender_contact_name?: string;
  readonly from_me?: boolean; readonly forwarded_from?: string; readonly quoted_author?: string;
}

export interface SenderNamesRecord { readonly contact?: string; readonly profile?: string; readonly raw: string }

export const nonEmpty = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

export function normalizeJid(raw: string | null | undefined): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim().toLowerCase(), at = trimmed.lastIndexOf('@');
  if (at <= 0) return trimmed;
  const userPart = trimmed.slice(0, at), dev = userPart.indexOf(':'), server = trimmed.slice(at + 1);
  return `${dev === -1 ? userPart : userPart.slice(0, dev)}@${server === 'c.us' ? 's.whatsapp.net' : server}`;
}

const jidHasServer = (j: string, srv: string): boolean => { const a = j.indexOf('@'); return a > 0 && j.slice(a + 1) === srv && DIGITS_RE.test(j.slice(0, a)); };
export const isPhoneJid = (j: string): boolean => jidHasServer(j, 's.whatsapp.net');
export const isLidJid = (j: string): boolean => jidHasServer(j, 'lid');
export const isGroupJid = (j: string): boolean => j.endsWith('@g.us');
export const isChannelJid = (j: string): boolean => j.endsWith('@broadcast') || j.endsWith('@newsletter');
export const phoneFromJid = (j: string): string | null => (isPhoneJid(j) ? `+${j.slice(0, j.indexOf('@'))}` : null);
export const conversationKindForJid = (j: string): ConversationKind => (isGroupJid(j) ? 'group' : isChannelJid(j) ? 'channel' : 'dm');
export const unsavedLidLabel = (lid: string): string => `Unsaved WhatsApp contact ·${LAST_FOUR_RE.exec(lid.slice(0, lid.indexOf('@')))?.[0] ?? lid}`;
export const cleanDisplayName = (raw: string | null | undefined): string | null => { const s = nonEmpty(raw); return s && !JID_LIKE_RE.test(s) ? s : null; };

function toPhoneJid(raw: string): string {
  const norm = normalizeJid(raw);
  if (isPhoneJid(norm)) return norm;
  const digits = norm.replace(/^\+/, '');
  return DIGITS_RE.test(digits) ? `${digits}@s.whatsapp.net` : '';
}

export class LidDirectory {
  private readonly lidToPhone = new Map<string, string>();
  private readonly phoneToLid = new Map<string, string>();
  seed(raw: unknown): void {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) if (typeof v === 'string') this.learnPair(k, v);
  }
  learnPair(a: string | undefined, b: string | undefined): void {
    if (!a || !b) return;
    const [na, nb] = [normalizeJid(a), normalizeJid(b)];
    const [lid, other] = isLidJid(na) ? [na, nb] : isLidJid(nb) ? [nb, na] : ['', ''];
    const pn = lid ? toPhoneJid(other) : '';
    if (lid && pn) { this.lidToPhone.set(lid, pn); this.phoneToLid.set(pn, lid); }
  }
  learnFromEvent(evt: SenderEventFields): void {
    const sender = normalizeJid(evt.sender_jid), chat = normalizeJid(evt.chat_jid);
    this.learnPair(sender, evt.sender_phone_jid);
    this.learnPair(sender, evt.sender_alt_jid);
    this.learnPair(sender, evt.sender_lid);
    if (evt.from_me !== true && !isGroupJid(chat) && !isChannelJid(chat)) this.learnPair(sender, chat);
  }
  phoneJidFor(lid: string): string | undefined { return this.lidToPhone.get(lid); }
  lidFor(phoneJid: string): string | undefined { return this.phoneToLid.get(phoneJid); }
  exportMap(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [lid, pn] of [...this.lidToPhone.entries()].sort(([a], [b]) => a.localeCompare(b))) out[lid] = pn;
    return out;
  }
}

export function buildSenderFact(evt: SenderEventFields, lids: LidDirectory, selfJid: string, selfLid: string): { readonly sender: NormalizedSenderFact; readonly names: SenderNamesRecord } {
  const isFromMe = evt.from_me === true, chatJid = normalizeJid(evt.chat_jid), rawSender = normalizeJid(evt.sender_jid);
  const effective = rawSender && !isGroupJid(rawSender) && !isChannelJid(rawSender)
    ? rawSender : isFromMe ? selfJid || selfLid : !isGroupJid(chatJid) && !isChannelJid(chatJid) ? chatJid : '';

  let phoneJid = isPhoneJid(effective) ? effective : toPhoneJid(evt.sender_phone_jid ?? '');
  let lidJid = isLidJid(effective) ? effective : normalizeJid(evt.sender_lid);
  if (!isLidJid(lidJid)) lidJid = '';
  if (!phoneJid && lidJid) phoneJid = lids.phoneJidFor(lidJid) ?? '';
  if (!lidJid && phoneJid) lidJid = lids.lidFor(phoneJid) ?? '';
  if (isFromMe && !phoneJid && isPhoneJid(selfJid)) phoneJid = selfJid;
  if (isFromMe && !lidJid && isLidJid(selfLid)) lidJid = selfLid;

  const contact = cleanDisplayName(evt.sender_contact_name), profile = cleanDisplayName(evt.sender_name);
  const raw = phoneFromJid(phoneJid) ?? (lidJid ? unsavedLidLabel(lidJid) : effective || 'WhatsApp System');
  const bestName = contact ?? profile ?? raw;
  const bestSrc: IdentityNameSource = contact ? 'contact' : profile ? 'profile' : 'raw';
  const distinctProfile = profile && profile !== bestName ? profile : null;
  const phoneReason = isLidJid(effective) ? 'whatsapp_lid_map' : 'whatsapp_phone_jid';

  const identities: NormalizedSenderIdentity[] = [];
  let profileEmitted = bestSrc === 'profile';
  const slot = (allowProfile: boolean): { display_name: string; name_source: IdentityNameSource } => {
    if (allowProfile && distinctProfile && !profileEmitted) { profileEmitted = true; return { display_name: distinctProfile, name_source: 'profile' }; }
    return { display_name: bestName, name_source: bestSrc };
  };

  if (phoneJid) identities.push({ kind: 'phone', value_norm: phoneFromJid(phoneJid)!, ...slot(false), link_reason: phoneReason });
  if (lidJid) identities.push({ kind: 'whatsapp_lid', value_norm: lidJid, ...slot(Boolean(phoneJid)), link_reason: phoneJid ? 'whatsapp_lid_map' : 'whatsapp_lid' });
  if (phoneJid) identities.push({ kind: 'provider_id', value_norm: phoneJid, ...slot(true), link_reason: phoneReason });
  if (identities.length === 0) {
    identities.push(effective
      ? { kind: 'provider_id', value_norm: effective, display_name: bestName, name_source: bestSrc, link_reason: 'whatsapp_jid' }
      : { kind: 'provider_id', value_norm: 'system@whatsapp', display_name: 'WhatsApp System', name_source: 'raw', is_shared: true, link_reason: 'whatsapp_system' });
  }
  const forwardedFrom = nonEmpty(evt.forwarded_from), quotedAuthor = nonEmpty(evt.quoted_author);
  return {
    sender: { identities, is_from_me: isFromMe, ...(forwardedFrom ? { forwarded_from: forwardedFrom } : {}), ...(quotedAuthor ? { quoted_author: quotedAuthor } : {}) },
    names: { ...(contact ? { contact } : {}), ...(profile ? { profile } : {}), raw },
  };
}
