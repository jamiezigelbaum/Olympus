import { FORWARDED_ORIGIN_UNKNOWN, localRelInside } from '@olympus/memory-core';
import type * as M from '@olympus/memory-core';

export const HANDOVER = 'spool';
const MSG_KINDS = new Set(['message', 'reaction', 'edit', 'system']);
const pairs = (s: string) => Object.fromEntries(s.split(' ').map((p) => p.split(':')));
const MIME: Record<string, string> = pairs(
  'audio:audio/ogg image:image/jpeg video:video/mp4 document:application/octet-stream text:text/plain',
);
const MEDIA: Record<string, M.MediaKind> = pairs(
  'audio:audio voice:audio voice_note:audio image:image photo:image sticker:image video:video video_note:video animation:video document:document file:document',
) as Record<string, M.MediaKind>;
const META_KEYS = (
  'chat_scope capture_id capture_seq sync_direction sourceVersion media_duration_seconds ' +
  'download_status mediaLeftOut conversationSize reactions service edited_at editedAt'
).split(' ');
const utf8 = new TextDecoder();

export type Rec = Record<string, unknown>;
export const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
export const rawTitle = (v: unknown) => (typeof v === 'string' && v.trim() ? v : undefined);
export const rec = (v: unknown): Rec | null =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Rec) : null;
export const pick = (r: Rec | null | undefined, ...ks: string[]) =>
  ks.map((k) => str(r?.[k])).find(Boolean);
export const idStr = (v: unknown): string | undefined =>
  typeof v === 'string'
    ? str(v)
    : typeof v === 'number' && Number.isInteger(v)
      ? String(v)
      : undefined;
export const pickId = (r: Rec | null | undefined, ...ks: string[]) =>
  ks.map((k) => idStr(r?.[k])).find(Boolean);
export const parseJson = (raw: string | undefined): Rec => {
  try {
    return raw ? (rec(JSON.parse(raw)) ?? {}) : {};
  } catch {
    return {};
  }
};
const parseMs = (v: unknown): number | null => {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Date.parse(v) : Number.NaN;
  return Number.isFinite(n) ? Math.trunc(n) : null;
};
const handle = (raw: string | undefined) => {
  const c = raw?.trim().replace(/^@+/, '').toLowerCase();
  return c ? `@${c}` : undefined;
};
const msgExtId = (chat: string, id: string) => (id.includes(':') ? id : `${chat}:${id}`);

export function mediaPath(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  if (localRelInside(raw, HANDOVER)) return raw;
  const p = raw.startsWith('media/') ? `${HANDOVER}/${raw}` : '';
  return p && localRelInside(p, HANDOVER) ? p : undefined;
}

export function expandEntities(text: string, rawEntities: unknown): string {
  if (!text || !Array.isArray(rawEntities) || !rawEntities.length) return text;
  const spans: { o: number; l: number; u: string }[] = [];
  for (const e of rawEntities) {
    const r = rec(e);
    const u = pick(r, 'url', 'href');
    const [o, l] = [r?.['offset'], r?.['length']];
    if (!u || typeof o !== 'number' || typeof l !== 'number') continue;
    if (!Number.isInteger(o) || !Number.isInteger(l) || o < 0 || l <= 0) continue;
    if (o + l <= text.length && !text.includes(u)) spans.push({ o, l, u });
  }
  if (!spans.length) return text;
  spans.sort((a, b) => a.o - b.o || b.l - a.l);
  let [out, pos] = ['', 0];
  for (const s of spans) {
    if (s.o < pos) continue;
    out += `${text.slice(pos, s.o)}${text.slice(s.o, s.o + s.l)} (${s.u})`;
    pos = s.o + s.l;
  }
  return out + text.slice(pos);
}

function convKind(raw: string | undefined, chat: string): M.ConversationKind {
  const t = raw?.toLowerCase();
  if (t === 'channel' || t === 'topic' || t === 'thread') return t;
  if (t === 'group' || t === 'supergroup' || t === 'megagroup') return 'group';
  return t === 'dm' || t === 'bot' || t === 'user' ? 'dm' : chat.startsWith('-') ? 'group' : 'dm';
}

function buildSender(m: Rec, ownerId: string | undefined) {
  const sid = pickId(m, 'sender_id', 'senderId');
  const h = handle(pick(m, 'sender_username', 'senderUsername'));
  const contact = pick(m, 'sender_contact_name', 'senderContactName');
  const profile = pick(m, 'sender_name', 'senderDisplayName', 'sender_display_name');
  const dn = contact ?? profile ?? h ?? (sid ? `Telegram user ${sid}` : 'Telegram System');
  const ns: M.IdentityNameSource = contact ? 'contact' : profile ? 'profile' : 'raw';
  const ids: M.NormalizedSenderIdentity[] = [];
  const add = (kind: M.IdentityKind, v: string | undefined, r: string, sh?: true) => {
    if (!v) return;
    const base = { kind, value_norm: v, display_name: sh ? 'Telegram System' : dn, link_reason: r };
    ids.push({ ...base, name_source: sh ? 'raw' : ns, ...(sh && { is_shared: true }) });
  };
  add('provider_id', sid, 'telegram_user_id');
  add('handle', h, 'telegram_username');
  add('phone', pick(m, 'sender_phone', 'senderPhone'), 'telegram_phone');
  if (!ids.length) add('provider_id', 'system@telegram', 'telegram_system', true);
  const fromMe =
    ['is_from_me', 'from_me', 'senderIsOwner', 'out'].some((k) => m[k] === true) ||
    Boolean(ownerId && sid === ownerId);
  const fwdFlag =
    m['forwarded'] === true || m['is_forwarded'] === true || Boolean(str(m['forwardSource']));
  const fwd =
    pick(
      m,
      'forwarded_from',
      'forwardFromName',
      'forwarded_channel_name',
      'forwarded_channel_id',
    ) ?? (fwdFlag ? FORWARDED_ORIGIN_UNKNOWN : undefined);
  const qa = pick(m, 'quoted_author', 'quotedAuthor');
  const sender: M.NormalizedSenderFact = {
    identities: ids,
    is_from_me: fromMe,
    ...(fwd && { forwarded_from: fwd }),
    ...(qa && { quoted_author: qa }),
  };
  return { sender, dn };
}

function addFolders(m: Rec, fmap: Map<string, M.NormalizedFolder>): string[] {
  const ids: string[] = [];
  const add = (id?: string, name?: string) => {
    if (!id) return;
    ids.push(id);
    if (!fmap.has(id)) fmap.set(id, { external_id: id, grouping_kind: 'folder', name: name ?? id });
  };
  add(pickId(m, 'folder_id', 'folderId'), pick(m, 'folder_name', 'folderName'));
  if (Array.isArray(m['folders'])) {
    for (const f of m['folders'].map(rec))
      if (f) add(pickId(f, 'id', 'external_id'), pick(f, 'name', 'title'));
  }
  return [...new Set(ids)];
}

export function normalizeSpoolFile(
  bytes: Uint8Array,
  partId: string,
  nowMs: number,
  ownerId?: string,
  maxParticipants?: number,
) {
  type Acc = { c: M.NormalizedConversation; p: Map<string, M.NormalizedSenderIdentity> };
  const cmap = new Map<string, Acc>();
  const fmap = new Map<string, M.NormalizedFolder>();
  const items: M.NormalizedItem[] = [];
  const mediaPaths = new Set<string>();
  let skipped = 0;

  const putConv = (c0: M.NormalizedConversation, part?: M.NormalizedSenderIdentity) => {
    let acc = cmap.get(c0.external_id);
    if (!acc) cmap.set(c0.external_id, (acc = { c: c0, p: new Map() }));
    else {
      const [at, prev] = [c0.last_item_at ?? null, acc.c.last_item_at ?? null];
      const last = at !== null && (prev === null || at > prev) ? at : prev;
      const meta = c0.metadata ? { ...acc.c.metadata, ...c0.metadata } : acc.c.metadata;
      const par = acc.c.parent_external_id ?? c0.parent_external_id;
      acc.c = {
        ...acc.c,
        title: c0.title || acc.c.title,
        last_item_at: last,
        ...(par && { parent_external_id: par }),
        ...(meta && { metadata: meta }),
        ...(c0.roster_complete !== undefined && { roster_complete: c0.roster_complete }),
        ...(c0.roster_synced_at !== undefined && { roster_synced_at: c0.roster_synced_at }),
      };
    }
    if (part && !part.is_shared) acc.p.set(`${part.kind}:${part.value_norm}`, part);
  };

  for (const rawLine of utf8.decode(bytes).split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    const parsed = parseJson(line);
    const inner = rec(parsed['message']);
    const [env, m]: [Rec, Rec] = inner ? [parsed, inner] : [{}, parsed];
    if (m['record_kind'] === 'chat_roster' || env['record_kind'] === 'chat_roster') {
      const rosterChat =
        pickId(m, 'chat_id', 'chatId', 'conversationId') ?? idStr(env['conversation_id']);
      if (!rosterChat) {
        skipped += 1;
        continue;
      }
      const rTitle =
        ['chat_title', 'chatTitle', 'group_title'].map((k) => rawTitle(m[k])).find(Boolean) ?? '';
      const rKind = convKind(pick(m, 'chat_type', 'chatType'), rosterChat);
      const rosterComplete =
        typeof m['roster_complete'] === 'boolean' ? m['roster_complete'] : undefined;
      const rosterSyncedAt =
        typeof m['roster_synced_at'] === 'number' && Number.isFinite(m['roster_synced_at'])
          ? Math.trunc(m['roster_synced_at'])
          : (parseMs(env['captured_at']) ?? nowMs);
      putConv({
        external_id: rosterChat,
        kind: rKind,
        title: rTitle,
        ...(rosterComplete !== undefined ? { roster_complete: rosterComplete } : {}),
        roster_synced_at: rosterSyncedAt,
      });
      const rawParticipants = Array.isArray(m['participants']) ? m['participants'] : [];
      for (const rawP of rawParticipants) {
        const pr = rec(rawP);
        if (!pr) continue;
        const pid = pickId(pr, 'id', 'user_id', 'userId');
        const uname = handle(pick(pr, 'username', 'handle'));
        const phone = pick(pr, 'phone');
        const dn =
          pick(pr, 'display_name', 'displayName', 'name') ??
          uname ??
          (pid ? `Telegram user ${pid}` : '');
        const ns: M.IdentityNameSource = pick(pr, 'display_name', 'displayName', 'name')
          ? 'profile'
          : 'raw';
        const rawRole = pick(pr, 'role');
        const role: M.ParticipantRole | undefined =
          rawRole === 'owner' || rawRole === 'admin' || rawRole === 'member' ? rawRole : undefined;
        const joinedAt =
          typeof pr['joined_at'] === 'number' && Number.isFinite(pr['joined_at'])
            ? Math.trunc(pr['joined_at'])
            : undefined;
        const roleO = {
          ...(role ? { role } : {}),
          ...(joinedAt !== undefined ? { joined_at: joinedAt } : {}),
        };
        if (pid) {
          putConv(
            { external_id: rosterChat, kind: rKind, title: rTitle },
            {
              kind: 'provider_id',
              value_norm: pid,
              display_name: dn,
              name_source: ns,
              link_reason: 'telegram_group_roster',
              ...roleO,
            },
          );
        } else if (uname) {
          putConv(
            { external_id: rosterChat, kind: rKind, title: rTitle },
            {
              kind: 'handle',
              value_norm: uname,
              display_name: dn,
              name_source: ns,
              link_reason: 'telegram_group_roster',
              ...roleO,
            },
          );
        } else if (phone) {
          putConv(
            { external_id: rosterChat, kind: rKind, title: rTitle },
            {
              kind: 'phone',
              value_norm: phone,
              display_name: dn || phone,
              name_source: ns,
              link_reason: 'telegram_group_roster',
              ...roleO,
            },
          );
        }
      }
      continue;
    }
    const rawId = pickId(m, 'id', 'message_id');
    const rawChat =
      pickId(m, 'chat_id', 'chatId', 'conversationId') ?? idStr(env['conversation_id']);
    const expPar =
      pickId(m, 'parent_conversation_id', 'parent_external_id') ??
      idStr(env['parent_conversation_id']);
    const topicId = pickId(m, 'topic_id', 'topicId', 'forum_topic_id', 'message_thread_id');
    const baseChat = expPar ?? rawChat;
    if (!rawId || !baseChat) {
      skipped += 1;
      continue;
    }

    const at = parseMs(m['date'] ?? m['sentAt'] ?? m['timestamp'] ?? m['authored_at']);
    const savedAt = parseMs(m['saved_at'] ?? env['captured_at'] ?? m['captured_at']) ?? at ?? nowMs;
    const { sender, dn } = buildSender(m, ownerId);
    const p0 = sender.identities[0];
    const gT = ['group_title', 'parent_title', 'chat_title', 'chatTitle']
      .map((k) => rawTitle(m[k]))
      .find(Boolean);
    const tT = ['topic_title', 'topicTitle', 'forum_topic_title']
      .map((k) => rawTitle(m[k]))
      .find(Boolean);
    const isTopic = Boolean(topicId) || Boolean(expPar && rawChat && expPar !== rawChat);
    let convId = rawChat ?? baseChat;
    if (isTopic) {
      const pKind =
        convKind(pick(m, 'chat_type', 'chatType'), baseChat) === 'channel' ? 'channel' : 'group';
      putConv({ external_id: baseChat, kind: pKind, title: gT ?? '', last_item_at: at }, p0);
      convId = expPar && rawChat && expPar !== rawChat ? rawChat : `${baseChat}:topic:${topicId}`;
      const title =
        gT && tT
          ? tT.startsWith(`${gT} — `)
            ? tT
            : `${gT} — ${tT}`
          : (tT ?? gT ?? `Topic ${topicId ?? ''}`.trim());
      const metadata: Rec = {};
      if (topicId) metadata['topic_id'] = topicId;
      if (tT) metadata['topic_title'] = tT;
      if (gT) metadata['group_title'] = gT;
      putConv(
        {
          external_id: convId,
          parent_external_id: baseChat,
          kind: 'topic',
          title,
          last_item_at: at,
          metadata,
        },
        p0,
      );
    } else {
      const kind = convKind(pick(m, 'chat_type', 'chatType'), convId);
      const cu = handle(pick(m, 'chat_username', 'chatUsername'));
      const title = kind === 'dm' ? (gT ?? (!sender.is_from_me ? dn : convId)) : (gT ?? '');
      putConv(
        {
          external_id: convId,
          kind,
          title,
          last_item_at: at,
          ...(cu && { metadata: { chat_username: cu } }),
        },
        p0,
      );
    }

    const att0 = Array.isArray(m['attachments']) ? rec(m['attachments'][0]) : null;
    const mt = (pick(m, 'media_type', 'mediaType') ?? pick(att0, 'type') ?? '').toLowerCase();
    const edTgt = pickId(m, 'edited_target_id', 'editedTargetId');
    const isEd =
      Boolean(edTgt) || m['is_edit'] === true || parseMs(m['edited_at'] ?? m['editedAt']) !== null;
    const rawTxt =
      typeof m['text'] === 'string'
        ? m['text']
        : typeof m['boundedText'] === 'string'
          ? m['boundedText']
          : '';
    const mkRaw = str(m['message_kind']);
    const mkDef: M.MessageKind =
      mt === 'reaction'
        ? 'reaction'
        : isEd
          ? 'edit'
          : rec(m['service']) && !rawTxt.trim()
            ? 'system'
            : 'message';
    const mk = (mkRaw && MSG_KINDS.has(mkRaw) ? mkRaw : mkDef) as M.MessageKind;
    const del =
      m['deleted'] === true ||
      m['revoked'] === true ||
      m['status'] === 'deleted' ||
      m['event'] === 'delete' ||
      env['event'] === 'delete' ||
      (mk === 'reaction' && m['reaction_removed'] === true);
    const mKind: M.MediaKind = mk === 'reaction' ? 'text' : (MEDIA[mt] ?? 'text');
    const exp = expandEntities(rawTxt, m['entities']);
    const body = del
      ? null
      : mk === 'reaction'
        ? (pick(m, 'reaction_key', 'reactionKey') ?? (exp || null))
        : mKind === 'audio'
          ? (str(exp) ?? null)
          : exp || null;
    const lp = mediaPath(
      pick(m, 'media_path', 'mediaPath') ?? pick(att0, 'local_path', 'media_path', 'mediaFile'),
    );
    if (lp) mediaPaths.add(lp);
    const mime =
      pick(m, 'media_mime', 'mediaMime') ??
      pick(att0, 'mime_type', 'mimeType') ??
      MIME[mKind] ??
      'application/octet-stream';
    const fn = pick(m, 'media_filename', 'mediaFilename') ?? pick(att0, 'filename', 'name');
    const rawSz =
      m['media_size_bytes'] ?? m['mediaSizeBytes'] ?? att0?.['size_bytes'] ?? att0?.['sizeBytes'];
    const sz =
      typeof rawSz === 'number' && Number.isInteger(rawSz) && rawSz >= 0 ? rawSz : undefined;
    const ref: M.NormalizedAttachmentRef | undefined =
      !del && lp
        ? {
            local_path: lp,
            mime_type: mime,
            ...(fn && { filename: fn }),
            ...(sz !== undefined && { size_bytes: sz }),
          }
        : undefined;
    const rep = pickId(
      m,
      'reply_to_message_id',
      'replyToMessageId',
      'reply_to_id',
      'quoted_message_id',
    );
    const rTgt = mk === 'reaction' ? pickId(m, 'reaction_target_id') : undefined;
    const replies = [
      ...new Set(
        [rTgt, rep].filter((v): v is string => Boolean(v)).map((v) => msgExtId(baseChat, v)),
      ),
    ];
    const rawFolderIds = addFolders(m, fmap);
    const folderIds =
      maxParticipants !== undefined && rawFolderIds.length > maxParticipants
        ? rawFolderIds.slice(0, maxParticipants)
        : rawFolderIds;
    const metadata: Rec = {};
    for (const k of META_KEYS) {
      const val = m[k] !== undefined ? m[k] : env[k];
      if (val !== undefined && val !== '') metadata[k] = val;
    }
    if (mk === 'edit' && edTgt && edTgt !== rawId) metadata['edit_event_id'] = rawId;
    items.push({
      part: partId,
      external_id: msgExtId(baseChat, mk === 'edit' && edTgt ? edTgt : rawId),
      conversation_external_id: convId,
      ...(folderIds.length && { folder_external_ids: folderIds }),
      ...(replies.length && { reply_to_external_ids: replies }),
      media_kind: mKind,
      message_kind: mk,
      sender,
      body_text: body,
      authored_at: at,
      saved_at: savedAt,
      status: del ? 'deleted' : 'live',
      ...(Object.keys(metadata).length && { metadata }),
      ...(ref && { attachment_ref: ref }),
    });
  }

  return {
    conversations: [...cmap.values()].map((e) => {
      const allParts = [...e.p.values()];
      const capped = maxParticipants !== undefined && allParts.length > maxParticipants;
      return {
        ...e.c,
        participants: capped ? allParts.slice(0, maxParticipants) : allParts,
        ...(capped ? { roster_complete: false } : {}),
      };
    }),
    folders: [...fmap.values()],
    items,
    mediaPaths: [...mediaPaths],
    skipped,
  };
}
