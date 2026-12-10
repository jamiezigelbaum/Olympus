// The made-up archive's v1 writer (reached through generate.ts) runs on Bun's
// SQLite; the connector's tests only call it, so its shape is declared loosely here.
declare module 'bun:sqlite' {
  export class Database {
    constructor(path: string, options?: Record<string, unknown>);
    query<R = unknown, P extends unknown[] = unknown[]>(
      sql: string,
    ): { all(...params: P): R[]; [member: string]: any };
    // biome-ignore lint/suspicious/noExplicitAny: Bun runtime module, test-only declaration
    [member: string]: any;
  }
}
