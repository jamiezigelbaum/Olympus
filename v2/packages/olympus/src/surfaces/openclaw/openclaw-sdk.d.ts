// Ambient types for host-provided OpenClaw durable outbound SDK (loaded lazily on direct send).
// Matches OpenClaw ReplyPayload (mediaUrl/mediaUrls references, never inline attachments)
// and per-payload durable send outcomes (payloadOutcomes).
declare module 'openclaw/plugin-sdk/channel-outbound' {
  export interface ReplyPayload {
    readonly text?: string;
    readonly mediaUrl?: string;
    readonly mediaUrls?: readonly string[];
    readonly replyToId?: string;
    readonly replyToTag?: boolean;
    readonly replyToCurrent?: boolean;
    readonly audioAsVoice?: boolean;
    readonly isError?: boolean;
    readonly isReasoning?: boolean;
    readonly isCompactionNotice?: boolean;
    readonly channelData?: Readonly<Record<string, unknown>>;
  }

  export interface DurableSendPayloadOutcome {
    readonly index: number;
    readonly status: 'sent' | 'delivered' | 'suppressed' | 'failed';
    readonly reason?: string;
    readonly error?: string;
    readonly stage?: string;
    readonly resultCount?: number;
    readonly sentBeforeError?: number;
  }

  export interface DurableSendParams {
    readonly cfg: unknown;
    readonly channel: string;
    readonly to: string;
    readonly payloads: readonly ReplyPayload[];
    readonly durability: 'required' | 'best_effort';
    readonly bestEffort: boolean;
  }

  export interface DurableSendResult {
    readonly status: 'sent' | 'delivered' | 'suppressed' | 'partial_failed' | 'failed';
    readonly payloadOutcomes?: readonly DurableSendPayloadOutcome[];
    readonly results?: readonly unknown[];
    readonly error?: string;
  }

  export function sendDurableMessageBatch(params: DurableSendParams): Promise<DurableSendResult>;
}
