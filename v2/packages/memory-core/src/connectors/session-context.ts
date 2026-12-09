// The one guard from a connector's context to a custom session's context (Amendment 46 part 5).
// No lane casts a context: code that calls `CustomSessionAuth` narrows with this guard.

import type { ConnectorContext, CustomSessionContext } from '../contracts/connector.ts';

/** True when the context carries a session store, so `CustomSessionAuth` may be called with it. */
export function isCustomSessionContext(ctx: ConnectorContext): ctx is CustomSessionContext {
  return ctx.sessionStore !== undefined;
}
