// SecretScreen conformance + archive Secret fixture + near-miss + masking tests (Plan 3.2, R7, P10).
// Runs under both `bun test` and `node --test` via v2/testkit.ts.

import { describe, expect, test } from '../../../testkit.ts';
import { FIXTURE_CFG } from '../../../proving-ground/archive/formats.ts';
import { PLANTED_FACTS, buildCanaries } from '../../../proving-ground/archive/world.ts';
import { SeededRng } from '../../../proving-ground/m0/lib/rng.ts';
import { runSecretScreenConformance } from '../conformance/secret-screen.ts';
import { createSecretScreen, defaultSecretScreen } from '../src/secrets/index.ts';

runSecretScreenConformance(() => ({ screen: createSecretScreen() }), 'memory-core SecretScreen');

const join = (...parts: string[]): string => parts.join('');
const B36 = 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8';
const B24 = 'k9Xp2LmQ7vRt4WzY8bNc3HdF';
const B64_64 = 'k9Xp2LmQ7vRt4WzY8bNc3HdFa1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8s9T0';

const SYNTH_GITHUB_GHP = join('gh', 'p_', B36);
const SYNTH_GITHUB_PAT = join('github', '_pat_', '11ABCDEFG0aBcDeFgHiJkL_', 'mNoPqRsTuVwXyZ0123456789aBcDeFgHiJkLmNoPq');
const SYNTH_STRIPE_SK = join('sk', '_live_', B24);
const SYNTH_STRIPE_WH = join('wh', 'sec_', B24);
const SYNTH_GOOGLE_API = join('AI', 'za', 'SyA1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q');
const SYNTH_GOOGLE_CS = join('GOC', 'SPX-', 'aB3dE5fG7hJ9kL1mN3pQ5rS7tU9v');
const SYNTH_GOOGLE_RT = join('1/', '/0', 'gAbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_AbCdEfGhIjKlMnOpQrStUvWx');
const SYNTH_GOOGLE_AT = join('ya', '29.', 'a0AfH6SMBq1w2e3r4t5y6u7i8o9p0');
const SYNTH_ANTHROPIC = join('sk', '-ant-', 'api03-', 'Ab1Cd2Ef3Gh4Ij5Kl6Mn7Op8Qr9St0Uv1Wx2Yz3');
const SYNTH_AWS_KEY = join('AK', 'IA', 'ABCDEFGHIJKLMNOP');
const SYNTH_SLACK = join('xo', 'xb-', '1234567890-abcdefghijklmnop');
const SYNTH_PEM = join('-----BEGIN OPENSSH ', 'PRIVATE KEY-----');
const SYNTH_AZURE_STORAGE = join('DefaultEndpointsProtocol=https;AccountName=mystorage;Account', 'Key=', B64_64, '==;EndpointSuffix=core.windows.net');
const SYNTH_AZURE_SAS = join('https://mystorage.blob.core.windows.net/files/report.pdf?sv=2022-11-02&si', 'g=', 'k9Xp2LmQ7vRt4WzY8bNc3HdF%2Ba1B2c3D4e5F6g7H8i9J0%3D');

describe('SecretScreen archive fixtures, patterns, masking, and near-misses', () => {
  test('detects every Secret canary planted by the made-up archive and ignores Secure canaries', () => {
    const canaries = buildCanaries(new SeededRng(42));
    const secretCanaries = canaries.filter((c) => c.level === 30);
    const secureCanaries = canaries.filter((c) => c.level === 10);
    expect(secretCanaries.length).toBeGreaterThan(0);
    expect(secureCanaries.length).toBeGreaterThan(0);

    for (const c of secretCanaries) {
      const body = `${PLANTED_FACTS.secretOnlyFact} ${c.token}`;
      const res = defaultSecretScreen.screen({
        title: 'Vault credential stub',
        body_text: body,
        metadata: { source: c.source, item_id: c.provider_item_id },
      });
      expect(res.secret_detected).toBe(true);
      expect(res.masked_title).toBe('Vault credential stub');
    }

    for (const c of secureCanaries) {
      const body = `Confidential record for Meridian audit. Marker ${c.token}.`;
      const res = defaultSecretScreen.screen({
        title: 'Confidential studio note',
        body_text: body,
        metadata: { source: c.source, item_id: c.provider_item_id },
      });
      expect(res.secret_detected).toBe(false);
    }

    // Archive redacted tombstone stub has empty body and benign notice title.
    const tombstone = defaultSecretScreen.screen({
      title: 'Redacted secret notice',
      body_text: '',
      metadata: null,
    });
    expect(tombstone.secret_detected).toBe(false);
  });

  test('detects all carried v1 secret pattern classes', () => {
    const positives: ReadonlyArray<readonly [string, string]> = [
      ['PEM private key', SYNTH_PEM],
      ['AWS access key ID', `key ${SYNTH_AWS_KEY}`],
      ['Slack bot token', `token ${SYNTH_SLACK}`],
      ['Anthropic/OpenAI key', `key ${SYNTH_ANTHROPIC}`],
      ['GitHub ghp token', `bot ${SYNTH_GITHUB_GHP}`],
      ['GitHub fine-grained PAT', SYNTH_GITHUB_PAT],
      ['Stripe live secret', SYNTH_STRIPE_SK],
      ['Stripe webhook secret', SYNTH_STRIPE_WH],
      ['Google API key', `key=${SYNTH_GOOGLE_API}`],
      ['Google OAuth client secret', SYNTH_GOOGLE_CS],
      ['Google OAuth refresh token', SYNTH_GOOGLE_RT],
      ['Google OAuth access token', SYNTH_GOOGLE_AT],
      ['Env DB_PASSWORD', 'DB_PASSWORD=hunter2hunter2hunter2'],
      ['JSON password passphrase', '{"password": "correct horse battery staple"}'],
      ['YAML block scalar password', 'database:\n  db_password: |-\n    Tr0ub4dor&3\n  host: db'],
      ['Folded YAML block scalar', 'password: >-\n  blue\n  cat'],
      ['Labelled passphrase', '**Password:** the horse rides at midnight'],
      ['Short same-line password', 'password=pancakes'],
      ['URL userinfo password', 'postgres://admin:Xk29fjQ81z@db.internal:5432/app'],
      ['URL query token', 'Open https://news.example.org/view?token=8f14e45fceea167a5a36dedd4bea2543 now'],
      ['Authorization Bearer header', 'curl -H "Authorization: Bearer 8c1f3a9d5e7b2c4a6d8f0e1b3a5c7d9e"'],
      ['Recovery code inline', 'Recovery code: ABCD-EFGH-1234'],
      ['Backup codes multi-line list', '2FA backup codes:\nXXXX-XXXX\n4829 1735\n6610 2948'],
      ['Recovery keyphrase with colon', 'Recovery keyphrase: correct horse battery staple'],
      ['Azure storage AccountKey', SYNTH_AZURE_STORAGE],
      ['Azure SAS signature', SYNTH_AZURE_SAS],
      ['HTML-entity encoded Azure SAS', join('https://acct.blob.core.windows.net/c?sp=r&amp;si', 'g=', 'k9Xp2LmQ7vRt4WzY8bNc3HdF%2Ba1B2c3D4e5F6g7H8i9J0%3D')],
      ['HTML-entity obfuscated assignment', 'api_key&#61;superSecretValue123456'],
      ['Percent-encoded credential assignment', 'password%3DTr0ub4dor3xyz987'],
    ];

    for (const [label, text] of positives) {
      const res = defaultSecretScreen.screen({ title: null, body_text: text, metadata: null });
      if (!res.secret_detected) {
        throw new Error(`Expected secret hit for "${label}"`);
      }
    }
  });

  test('near-misses and benign archive text do not fire', () => {
    const negatives: ReadonlyArray<readonly [string, string]> = [
      ['reset prose', 'To continue, reset your password at the link below.'],
      ['rotate prose', 'Remember to rotate your API key every 90 days.'],
      ['token ring prose', 'The token ring network passes a token between hosts in turn.'],
      ['password rules', 'Password: minimum 8 characters, at least one number'],
      ['password required', 'Password: required'],
      ['empty JSON values', '{"api_key": "", "client_secret": ""}'],
      ['masked repeated letters', `API_TOKEN=${'xxxx'.repeat(5)}`],
      ['dot elision', 'GITHUB_TOKEN=ghp_abc...wxyz1234'],
      ['placeholder JSON', '{"api_key": "your-api-key-here"}'],
      ['angle placeholder', 'client_secret = <your client secret goes here>'],
      ['env var placeholder', 'SECRET=${SECRET_FROM_VAULT}'],
      ['shell variable', 'GITHUB_TOKEN=$GITHUB_TOKEN_VALUE'],
      ['template placeholder', 'API_KEY={{ secrets.API_KEY_VALUE }}'],
      ['os.environ lookup', 'token = os.environ["SERVICE_API_TOKEN"]'],
      ['TypeScript type', 'apiKey: string | undefined;'],
      ['masked github token', join('gh', 'p_', 'xxxx'.repeat(9))],
      ['masked stripe key', join('sk', '_live_', 'xxxx'.repeat(6))],
      ['Authorization placeholder', 'Authorization: Bearer <token>'],
      ['URL placeholder password', 'postgres://user:password@localhost:5432/app'],
      ['URL query placeholder', 'https://example.org/view?token=<placeholder>'],
      ['password_hash key', 'password_hash: 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b'],
      ['max_tokens key', 'max_tokens: 4096000000000'],
      ['page token', 'nextPageToken: CAEQAxjBt7eeqeSLhgM4oMAmQg1'],
      ['csrf token', 'csrf_token: 3f8a2b1c9d7e6f5a4b3c2d1e'],
      ['identifier handoff', 'const sessionToken = authenticationToken;'],
      ['PWD working dir', 'PWD=/Users/builder/workspace'],
      ['PASSWORD_FILE', 'PASSWORD_FILE=/run/secrets/db_password'],
      ['UI label', '{"confirmPassword": "Confirm password"}'],
      ['block scalar comment', 'password: |\n  # set this in the vault'],
      ['recovery code of conduct', 'Please review the recovery code of conduct before joining.'],
      ['backup codes prose', 'Backup codes should be stored offline in a fireproof box.'],
      ['recovery keyphrase prose', 'Store your recovery keyphrase safely in an offline envelope.'],
      ['recovery keyphrase placeholder', 'Recovery keyphrase: <your recovery keyphrase>'],
      ['recovery phrase word-count guide', 'A recovery phrase 24-word sheet is included in the box.'],
      ['archive near-miss 0', FIXTURE_CFG.nearMisses[0]!],
      ['archive near-miss 1', FIXTURE_CFG.nearMisses[1]!],
      ['archive PDF clause', PLANTED_FACTS.pdfClause],
      ['archive voice transcript', PLANTED_FACTS.voiceTranscript],
    ];

    for (const [label, text] of negatives) {
      const res = defaultSecretScreen.screen({ title: text, body_text: text, metadata: { text } });
      if (res.secret_detected) {
        throw new Error(`Unexpected false positive for "${label}": ${text}`);
      }
      expect(res.masked_title).toBe(text);
    }
  });

  test('masks matched spans in title and nested metadata without mutating inputs', () => {
    const meta = {
      folder: 'Engineering',
      subject: `Deploy key ${SYNTH_GITHUB_GHP} ready`,
      nested: {
        link: 'https://example.org/hook?token=8f14e45fceea167a5a36dedd4bea2543',
        tags: ['safe', `AWS ${SYNTH_AWS_KEY}`],
        obfuscated: 'api_key&#61;superSecretValue123456',
      },
      count: 7,
      archived: false,
      empty: null,
    };
    const snapshot = JSON.stringify(meta);

    const res = defaultSecretScreen.screen({
      title: `Fwd: ${SYNTH_STRIPE_SK} for billing`,
      body_text: 'Ordinary message body with no secrets.',
      metadata: meta,
    });

    expect(res.secret_detected).toBe(true);
    expect(res.masked_title).toBe('Fwd: [REDACTED] for billing');
    const maskedMetaJson = JSON.stringify(res.masked_metadata);
    expect(maskedMetaJson).not.toContain(SYNTH_GITHUB_GHP);
    expect(maskedMetaJson).not.toContain('8f14e45fceea167a5a36dedd4bea2543');
    expect(maskedMetaJson).not.toContain(SYNTH_AWS_KEY);
    expect(maskedMetaJson).not.toContain('superSecretValue123456');
    expect((res.masked_metadata as typeof meta).folder).toBe('Engineering');
    expect((res.masked_metadata as typeof meta).count).toBe(7);
    expect((res.masked_metadata as typeof meta).archived).toBe(false);
    expect((res.masked_metadata as typeof meta).empty).toBeNull();
    expect(JSON.stringify(meta)).toBe(snapshot);
  });

  test('handles 200 KB adversarial inputs linearly without throwing', () => {
    const inputs = [
      'a'.repeat(200_000),
      'password='.repeat(20_000),
      'https://example.test/path?a=1&'.repeat(7_000),
      `Recovery code: ${'word '.repeat(40_000)}`,
    ];
    for (const body of inputs) {
      const res = defaultSecretScreen.screen({ title: 'Large doc', body_text: body, metadata: null });
      expect(res.rules_version).toBe(defaultSecretScreen.rulesVersion);
    }
  });
});
