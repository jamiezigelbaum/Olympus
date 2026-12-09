// Sole thrown-value formatter for @olympus/models (Fifth step, rule 2).
// Total: any value gives a string and it never throws.

export const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

export function safeInstanceOf<T>(
  value: unknown,
  ctor: abstract new (...args: never[]) => T,
): value is T {
  try {
    return value instanceof ctor;
  } catch {
    return false;
  }
}

export function errMsg(err: unknown, apiKey?: string): string {
  let raw: string | undefined;
  if (typeof err === 'string') {
    raw = err;
  } else {
    try {
      if (err instanceof Error) {
        const msg: unknown = err.message;
        if (typeof msg === 'string') raw = msg;
      }
    } catch {
      // Fall through to generic conversion.
    }
    if (raw === undefined) {
      try {
        raw = String(err);
      } catch {
        raw = 'Unprintable error';
      }
    }
  }
  const masked = raw.replace(/Bearer\s+\S+/gi, 'Bearer [redacted]');
  return apiKey ? masked.split(apiKey).join('[redacted]') : masked;
}
