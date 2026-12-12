// Public entrypoint for @olympus/dashboard (Milestone 4, Plan 10 & 11.11, R18, R29, R39).

export { createDashboardHandler } from './server.ts';
export { DashboardApiClient, SESSION_COOKIE_NAME } from './client.ts';
export { DASHBOARD_SECURITY_HEADERS, escapeHtml, renderLayout } from './html.ts';
export { DASHBOARD_CSS } from './theme.ts';
export type {
  ApiResult,
  ApprovalRecord,
  BinaryExportResult,
  DashboardAuditEntry,
  DashboardHandlerOptions,
  DashboardHttpHandler,
  DashboardPolicySnapshot,
  DashboardRequestContext,
  DashboardResponseSpec,
  DashboardTab,
  DoctorCheck,
  NeedsYouItem,
  PasskeySummary,
  RedeemOneTimeLinkResponse,
  StatusResponse,
  StatusSourceEntry,
  UnlockChallengeResponse,
  UnlockSessionResponse,
  UnlockStatusResponse,
} from './types.ts';
