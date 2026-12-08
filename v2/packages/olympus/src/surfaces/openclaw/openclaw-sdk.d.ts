// Ambient types for host-provided OpenClaw durable outbound SDK (loaded lazily on direct send).
declare module 'openclaw/plugin-sdk/channel-outbound' {
  export interface DurableSendPayload {
    readonly text?: string;
    readonly attachments?: readonly { readonly filename: string; readonly mimeType: string; readonly content: string }[];
  }
  export interface DurableSendParams {
    readonly cfg: unknown; readonly channel: string; readonly to: string;
    readonly payloads: readonly DurableSendPayload[];
    readonly durability: 'required' | 'best_effort'; readonly bestEffort: boolean;
  }
  export interface DurableSendResult { readonly status: 'sent' | 'suppressed' | 'partial_failed' | 'failed'; readonly error?: string; }
  export function sendDurableMessageBatch(params: DurableSendParams): Promise<DurableSendResult>;
}
