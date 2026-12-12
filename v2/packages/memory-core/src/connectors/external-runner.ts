// User-added external source runner (M5, Plan §9, R31).
// Executes an external program emitting normalized JSON-lines NormalizedBatch objects on stdout.
// Never loads foreign code in-process; passes cursor and optional short-lived token via stdin JSON.

import { spawn } from 'node:child_process';
import type {
  Connector,
  ConnectorSyncResult,
  NormalizedBatch,
  SourceAuthSpec,
  SourceCapabilities,
  SourceDescriptor,
  SourceFreshnessSpec,
} from '../contracts/connector.ts';
import type { MediaKind } from '../types.ts';

export interface UserSourceManifest {
  readonly sourceId: string;
  readonly displayName: string;
  readonly partId?: string;
  readonly partDisplayName?: string;
  readonly recordKind?: MediaKind;
  readonly command: readonly [string, ...string[]];
  readonly auth: SourceAuthSpec;
  readonly freshness?: SourceFreshnessSpec;
  readonly capabilities?: Partial<SourceCapabilities>;
}

const DEFAULT_LOGO_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor">' +
  '<circle cx="12" cy="12" r="9"/></svg>';

export function descriptorFromUserManifest(manifest: UserSourceManifest): SourceDescriptor {
  const partId = manifest.partId ?? 'default';
  return Object.freeze<SourceDescriptor>({
    sourceId: manifest.sourceId,
    displayName: manifest.displayName,
    logoSvg: DEFAULT_LOGO_SVG,
    auth: manifest.auth,
    capabilities: {
      folders: Boolean(manifest.capabilities?.folders),
      conversations: Boolean(manifest.capabilities?.conversations),
      labels: Boolean(manifest.capabilities?.labels),
      senders: Boolean(manifest.capabilities?.senders),
      media: Boolean(manifest.capabilities?.media),
      children: Boolean(manifest.capabilities?.children),
    },
    ruleGroupings: ['source', 'account', 'item'],
    parts: [
      {
        partId,
        displayName: manifest.partDisplayName ?? manifest.displayName,
        recordKind: manifest.recordKind ?? 'document',
        freshness: manifest.freshness ?? {
          mode: 'interval',
          intervalLimit: 'SYNC_INTERVAL_DAILY_MS',
        },
        costModel: { kind: 'free' },
      },
    ],
  });
}

export function createExternalConnector(
  manifest: UserSourceManifest,
  options: { readonly getToken?: () => Promise<string | null> } = {},
): Connector {
  const descriptor = descriptorFromUserManifest(manifest);

  async function sync(ctx: Parameters<Connector['sync']>[0]): Promise<ConnectorSyncResult> {
    const cursor = await ctx.getCursor();
    const token = options.getToken ? await options.getToken() : null;
    const stallMs = ctx.limits.USER_CONNECTOR_STALL_MS;
    const [bin, ...args] = manifest.command;

    return new Promise<ConnectorSyncResult>((resolve) => {
      const child = spawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'] });
      let itemsEmitted = 0;
      let stdoutBuf = '';
      let stderrBuf = '';
      let settled = false;
      let emitChain: Promise<void> = Promise.resolve();
      let emitError: Error | null = null;

      const finish = (res: ConnectorSyncResult): void => {
        if (settled) return;
        settled = true;
        clearTimeout(stallTimer);
        ctx.signal.removeEventListener('abort', onAbort);
        resolve(res);
      };

      const resetStall = (): ReturnType<typeof setTimeout> =>
        setTimeout(() => {
          child.kill('SIGTERM');
          finish({
            outcome: 'transient',
            items_emitted: itemsEmitted,
            message: 'User connector stalled.',
          });
        }, stallMs);
      let stallTimer = resetStall();

      const bumpStall = (): void => {
        clearTimeout(stallTimer);
        stallTimer = resetStall();
      };

      const onAbort = (): void => {
        child.kill('SIGTERM');
        finish({ outcome: 'transient', items_emitted: itemsEmitted, message: 'Sync aborted.' });
      };
      ctx.signal.addEventListener('abort', onAbort, { once: true });

      const enqueueLine = (line: string): void => {
        const trimmed = line.trim();
        if (!trimmed) return;
        emitChain = emitChain.then(async () => {
          if (settled || emitError) return;
          let parsed: unknown;
          try {
            parsed = JSON.parse(trimmed);
          } catch {
            emitError = new Error('User connector emitted invalid JSON line.');
            child.kill('SIGTERM');
            return;
          }
          const batch = parsed as NormalizedBatch;
          if (!batch || !Array.isArray(batch.items)) {
            emitError = new Error('User connector JSON line missing items array.');
            child.kill('SIGTERM');
            return;
          }
          await ctx.emit(batch);
          itemsEmitted += batch.items.length;
        });
      };

      child.stdout?.on('data', (chunk: Buffer) => {
        bumpStall();
        stdoutBuf += chunk.toString('utf8');
        let nl = stdoutBuf.indexOf('\n');
        while (nl >= 0) {
          const line = stdoutBuf.slice(0, nl);
          stdoutBuf = stdoutBuf.slice(nl + 1);
          enqueueLine(line);
          nl = stdoutBuf.indexOf('\n');
        }
      });

      child.stderr?.on('data', (chunk: Buffer) => {
        bumpStall();
        if (stderrBuf.length < 2_048) stderrBuf += chunk.toString('utf8'); // number-ok: bounded stderr cap
      });

      child.on('error', (err) => {
        finish({ outcome: 'transient', items_emitted: itemsEmitted, message: err.message });
      });

      child.on('close', (code) => {
        if (stdoutBuf.trim()) enqueueLine(stdoutBuf);
        void emitChain.then(() => {
          if (emitError) {
            finish({
              outcome: 'item_bad',
              items_emitted: itemsEmitted,
              message: emitError.message,
            });
          } else if (code === 0) {
            finish({ outcome: 'ok', items_emitted: itemsEmitted });
          } else {
            finish({
              outcome: 'transient',
              items_emitted: itemsEmitted,
              message: stderrBuf.trim() || `User connector exited with code ${String(code)}`,
            });
          }
        });
      });

      const envelope = JSON.stringify({
        account_id: ctx.accountId,
        part_id: ctx.partId,
        cursor,
        ...(token ? { access_token: token } : {}),
      });
      child.stdin?.end(`${envelope}\n`);
    });
  }

  return { descriptor, sync };
}
