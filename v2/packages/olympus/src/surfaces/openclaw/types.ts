// OpenClaw host SDK shapes, plugin config, and surface options (Plan 5, 6, R18, R21, R27).
import type { ConnectorRegistryView, Limits } from '@olympus/memory-core';
import type { DurableSendParams, DurableSendResult } from 'openclaw/plugin-sdk/channel-outbound';
import type { StatusResponse } from '../../engine/api-types.ts';

export type OpenClawDurableSend = (params: DurableSendParams) => Promise<DurableSendResult>;

export interface OpenClawToolContext {
  readonly sessionId?: string;
  readonly sessionKey?: string;
  readonly turnId?: string;
  readonly runId?: string;
  readonly chatType?: string;
  readonly conversationType?: string;
  readonly isGroup?: boolean;
  readonly senderIsOwner?: boolean;
  readonly requester?: { readonly senderIsOwner?: boolean; readonly senderId?: string };
  readonly trigger?: string;
  readonly inputProvenance?: {
    readonly kind?: string;
    readonly jobId?: string;
    readonly sourceTool?: string;
  };
  readonly deliveryContext?: {
    readonly channel?: string;
    readonly to?: string;
    readonly accountId?: string;
  };
}

export interface OpenClawCronJob {
  readonly id?: string;
  readonly jobId?: string;
  readonly payload?: { readonly kind?: string; readonly message?: string };
}

export interface OpenClawCronService {
  list(): Promise<readonly OpenClawCronJob[]> | readonly OpenClawCronJob[];
}

export interface OpenClawGatewayServiceContext {
  getCron?(): OpenClawCronService | undefined;
}

export interface OpenClawBeforeToolCallEvent {
  readonly toolName?: string;
  readonly name?: string;
  readonly toolCallId?: string;
  readonly params?: unknown;
}

export type OpenClawApprovalDecision = 'allow-once' | 'deny';
export type OpenClawApprovalResolution =
  | OpenClawApprovalDecision
  | 'allow-always'
  | 'timeout'
  | 'cancelled';

export interface OpenClawApprovalResolutionMeta {
  readonly senderIsOwner?: boolean;
  readonly approverId?: string;
  readonly approvers?: readonly string[];
}

export interface OpenClawRequireApproval {
  readonly title: string;
  readonly description: string;
  readonly severity?: 'info' | 'warning' | 'critical';
  readonly timeoutMs: number;
  readonly allowedDecisions: readonly OpenClawApprovalDecision[];
  readonly onResolution?: (
    resolution: OpenClawApprovalResolution,
    meta?: OpenClawApprovalResolutionMeta,
  ) => Promise<void> | void;
}

export interface OpenClawBeforeToolCallResult {
  readonly params?: Record<string, unknown>;
  readonly block?: boolean;
  readonly blockReason?: string;
  readonly requireApproval?: OpenClawRequireApproval;
}

export interface OpenClawToolResult {
  readonly content: readonly { readonly type: 'text'; readonly text: string }[];
  readonly details?: unknown;
  readonly isError?: boolean;
}

export interface OpenClawTool {
  readonly name: string;
  readonly label: string;
  readonly description: string;
  readonly parameters: Readonly<Record<string, unknown>>;
  execute(toolCallId: string, params: unknown, signal?: AbortSignal): Promise<OpenClawToolResult>;
}

export type OpenClawToolFactory = (toolContext?: OpenClawToolContext) => OpenClawTool;

export interface OpenClawPluginApi {
  readonly pluginConfig?: unknown;
  readonly config?: unknown;
  registerTool(toolOrFactory: OpenClawTool | OpenClawToolFactory): void;
  on?(hookName: string, handler: (...args: unknown[]) => unknown): void;
  registerHook?(hookName: string, handler: (...args: unknown[]) => unknown): void;
  registerService?(service: {
    readonly id: string;
    start(ctx?: OpenClawGatewayServiceContext): Promise<void> | void;
    stop?(): Promise<void> | void;
  }): void;
}

/** Reserved extension seam for Milestone 4's R21 Argus all-slot model check. */
export type SecureModelSlotVerifier = (openClawConfig: unknown) => boolean;

export interface OpenClawTransportOptions {
  readonly baseUrl?: string;
  readonly bearerToken?: string | (() => string | undefined);
  readonly fetchImpl?: typeof fetch;
}

export interface OpenClawClientOptions extends OpenClawTransportOptions {
  readonly limits: Limits;
}

export interface OpenClawPluginOptions extends OpenClawTransportOptions {
  readonly sendDurableMessageBatch?: OpenClawDurableSend;
  readonly getCron?: () => OpenClawCronService | undefined;
  readonly registry?: Pick<ConnectorRegistryView, 'listSourceIds'>;
  readonly initialStatus?: StatusResponse;
  readonly pollDelayMs?: number;
  readonly verifySecureModelSlots?: SecureModelSlotVerifier;
}
