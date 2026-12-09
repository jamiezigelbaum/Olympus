// Shared chat connector kit (Plan 9, R42, Amendment 7). Zero source names.

import {
  FORWARDED_ORIGIN_UNKNOWN,
  type NormalizedAttachmentRef,
  type NormalizedConversation,
  type NormalizedItem,
  type NormalizedSenderFact,
  type NormalizedSenderIdentity,
} from '../contracts/connector.ts';
import type { ConversationKind, MediaKind } from '../types.ts';

export const mapChatConversation = (
  externalId: string,
  kind: ConversationKind,
  title: string,
  extra: {
    readonly parentExternalId?: string | null;
    readonly lastItemAt?: number | null;
    readonly participants?: readonly NormalizedSenderIdentity[];
    readonly metadata?: Readonly<Record<string, unknown>>;
  } = {},
): NormalizedConversation => ({
  external_id: externalId,
  parent_external_id: extra.parentExternalId ?? null,
  kind,
  title,
  last_item_at: extra.lastItemAt ?? null,
  ...(extra.participants ? { participants: extra.participants } : {}),
  ...(extra.metadata ? { metadata: extra.metadata } : {}),
});

export const mapChatSender = (
  identities: readonly NormalizedSenderIdentity[],
  isFromMe: boolean,
  extra: {
    readonly forwarded?: boolean;
    readonly forwardedFrom?: string | null;
    readonly quotedAuthor?: string | null;
  } = {},
): NormalizedSenderFact => ({
  identities,
  is_from_me: isFromMe,
  forwarded_from:
    extra.forwardedFrom?.trim() || (extra.forwarded ? FORWARDED_ORIGIN_UNKNOWN : null),
  quoted_author: extra.quotedAuthor ?? null,
});

export interface ChatMessageInput {
  readonly part: string;
  readonly externalId: string;
  readonly conversationExternalId: string;
  readonly mediaKind?: MediaKind;
  readonly bodyText?: string | null;
  readonly title?: string | null;
  readonly sender: NormalizedSenderFact;
  readonly replyToExternalIds?: readonly string[];
  readonly authoredAt?: number | null;
  readonly savedAt: number;
  readonly supersededByExternalId?: string | null;
  readonly attachmentRef?: NormalizedAttachmentRef;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export function mapChatMessage(i: ChatMessageInput): NormalizedItem {
  const replies = i.replyToExternalIds?.filter((id) => id.trim().length > 0);
  return {
    part: i.part,
    external_id: i.externalId,
    conversation_external_id: i.conversationExternalId,
    media_kind: i.mediaKind ?? 'text',
    message_kind: 'message',
    title: i.title ?? null,
    sender: i.sender,
    body_text: i.bodyText ?? null,
    authored_at: i.authoredAt ?? null,
    saved_at: i.savedAt,
    ...(replies?.length ? { reply_to_external_ids: replies } : {}),
    ...(i.supersededByExternalId
      ? { status: 'superseded' as const, superseded_by_external_id: i.supersededByExternalId }
      : {}),
    ...(i.attachmentRef ? { attachment_ref: i.attachmentRef } : {}),
    ...(i.metadata ? { metadata: i.metadata } : {}),
  };
}

export const mapChatEdit = (
  part: string,
  externalId: string,
  bodyText: string,
  savedAt: number,
  conversationExternalId: string | null = null,
): NormalizedItem => ({
  part,
  external_id: externalId,
  conversation_external_id: conversationExternalId,
  media_kind: 'text',
  message_kind: 'edit',
  body_text: bodyText,
  saved_at: savedAt,
});

export const mapChatReaction = (
  part: string,
  externalId: string,
  targetExternalId: string,
  conversationExternalId: string,
  sender: NormalizedSenderFact,
  emoji: string,
  savedAt: number,
  authoredAt: number | null = null,
): NormalizedItem => ({
  part,
  external_id: externalId,
  conversation_external_id: conversationExternalId,
  reply_to_external_ids: [targetExternalId],
  media_kind: 'text',
  message_kind: 'reaction',
  sender,
  body_text: emoji,
  authored_at: authoredAt,
  saved_at: savedAt,
});
