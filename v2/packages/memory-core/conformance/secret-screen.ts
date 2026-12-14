// SecretScreen contract conformance suite (Plan 3.2, R7, R8, P10, freeze review section A).

import { describe, expect, test } from '../../../testkit.ts';
import type { SecretScreen } from '../src/contracts/secret-screen.ts';

export interface SecretScreenTestHarness {
  readonly screen: SecretScreen;
  /** Sample text guaranteed to contain a detectable secret (defaults to synthetic AWS-like + PEM canary). */
  readonly secretBodyText?: string;
  /** Sample title containing a detectable secret token to verify metadata masking. */
  readonly secretTitle?: string;
  /** Token expected to be absent from masked_title / masked_metadata. */
  readonly secretToken?: string;
}

export type SecretScreenFactory = () => SecretScreenTestHarness | Promise<SecretScreenTestHarness>;

const DEFAULT_SECRET_TOKEN = 'sk-proj-syntheticCanaryToken9876543210ABCDEFGH';
const DEFAULT_SECRET_BODY = `${'-----BEGIN ' + 'PRIVATE KEY-----'}\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC0\n-----END PRIVATE KEY-----\nkey=${DEFAULT_SECRET_TOKEN}`;

export function runSecretScreenConformance(
  makeScreen: SecretScreenFactory,
  label = 'SecretScreen',
): void {
  describe(`${label} conformance`, () => {
    test('exposes non-empty rulesVersion and passes benign text cleanly', async () => {
      const { screen } = await makeScreen();
      expect(screen.rulesVersion.length).toBeGreaterThan(0);

      const res = screen.screen({
        title: 'Weekly project notes',
        body_text: 'Met with Dana on Tuesday to review the kitchen renovation schedule.',
        metadata: { folder: 'Notes', tag: 'home' },
      });
      expect(res.secret_detected).toBe(false);
      expect(res.rules_version).toBe(screen.rulesVersion);
      expect(res.masked_title).toBe('Weekly project notes');
    });

    test('detects secrets synchronously in body_text', async () => {
      const harness = await makeScreen();
      const body = harness.secretBodyText ?? DEFAULT_SECRET_BODY;
      const res = harness.screen.screen({
        title: 'Server notes',
        body_text: body,
        metadata: null,
      });
      expect(res.secret_detected).toBe(true);
      expect(res.rules_version).toBe(harness.screen.rulesVersion);
    });

    test('masks secret tokens appearing in title and metadata', async () => {
      const harness = await makeScreen();
      const token = harness.secretToken ?? DEFAULT_SECRET_TOKEN;
      const title = harness.secretTitle ?? `Credential ${token}`;
      const res = harness.screen.screen({
        title,
        body_text: null,
        metadata: { note: `token=${token}` },
      });
      expect(res.secret_detected).toBe(true);
      expect(res.masked_title ?? '').not.toContain(token);
      expect(JSON.stringify(res.masked_metadata ?? {})).not.toContain(token);
    });
  });
}
