import { readFile, writeFile } from 'node:fs/promises';
// SecretScreen conformance + archive Secret fixture + near-miss + masking tests (Plan 3.2, R7, P10).
// Runs under Bun via v2/testkit.ts.

import { join as joinPath } from 'node:path';
import { describe, expect, test, withTempDir } from '../../../testkit.ts';
import { FIXTURE_CFG } from '../../../proving-ground/archive/formats.ts';
import { PLANTED_FACTS, buildCanaries } from '../../../proving-ground/archive/world.ts';
import { SeededRng } from '../../../proving-ground/m0/lib/rng.ts';
import { runSecretScreenConformance } from '../conformance/secret-screen.ts';
import { SECRET_PATTERNS, createSecretScreen, defaultSecretScreen } from '../src/secrets/index.ts';

import { NAMED_REFERENCES } from './l2-html-entities.fixture.ts';

runSecretScreenConformance(() => ({ screen: createSecretScreen() }), 'memory-core SecretScreen');

const join = (...parts: string[]): string => parts.join('');
const B36 = 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8';
const B24 = 'k9Xp2LmQ7vRt4WzY8bNc3HdF';
const B64_64 = 'k9Xp2LmQ7vRt4WzY8bNc3HdFa1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8s9T0';

// Synthetic tokens built from vendor prefix patterns (patterns are data, labels stay neutral).
const SYNTH_PREFIX_GHP = join('gh', 'p_', B36);
const SYNTH_PREFIX_PAT = join(
  'git',
  'hub_pat_',
  '11ABCDEFG0aBcDeFgHiJkL_',
  'mNoPqRsTuVwXyZ0123456789aBcDeFgHiJkLmNoPq',
);
const SYNTH_PREFIX_SK_LIVE = join('sk', '_live_', B24);
const SYNTH_PREFIX_WHSEC = join('wh', 'sec_', B24);
const SYNTH_PREFIX_AIZA = join('AI', 'za', 'SyA1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q');
const SYNTH_PREFIX_GOCSPX = join('GOC', 'SPX-', 'aB3dE5fG7hJ9kL1mN3pQ5rS7tU9v');
const SYNTH_PREFIX_OAUTH_RT = join(
  '1/',
  '/0',
  'gAbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_AbCdEfGhIjKlMnOpQrStUvWx',
);
const SYNTH_PREFIX_OAUTH_AT = join('ya', '29.', 'a0AfH6SMBq1w2e3r4t5y6u7i8o9p0');
const SYNTH_PREFIX_SK = join('sk', '-ant-', 'api03-', 'Ab1Cd2Ef3Gh4Ij5Kl6Mn7Op8Qr9St0Uv1Wx2Yz3');
const SYNTH_PREFIX_AKIA = join('AK', 'IA', 'ABCDEFGHIJKLMNOP');
const SYNTH_PREFIX_XOXB = join('xo', 'xb-', '1234567890-abcdefghijklmnop');
const SYNTH_PEM = join('-----BEGIN OPENSSH ', 'PRIVATE KEY-----');
const SYNTH_STORAGE_KEY = join(
  'DefaultEndpointsProtocol=https;AccountName=mystorage;Account',
  'Key=',
  B64_64,
  '==;EndpointSuffix=storage.example.test',
);
const SYNTH_SAS_URL = join(
  'https://storage.example.test/files/report.pdf?sv=2022-11-02&si',
  'g=',
  'k9Xp2LmQ7vRt4WzY8bNc3HdF%2Ba1B2c3D4e5F6g7H8i9J0%3D',
);
const QUALIFIER_P = join('Pers', 'onal');

const POSITIVE_FIXTURES: ReadonlyArray<readonly [string, string]> = [
  ['PEM private key header', SYNTH_PEM],
  ['token with AKIA prefix', `key ${SYNTH_PREFIX_AKIA}`],
  ['token with xoxb- prefix', `token ${SYNTH_PREFIX_XOXB}`],
  ['token with sk- prefix', `key ${SYNTH_PREFIX_SK}`],
  ['token with ghp_ prefix', `bot ${SYNTH_PREFIX_GHP}`],
  ['token with fine-grained pat prefix', SYNTH_PREFIX_PAT],
  ['token with sk_live_ prefix', SYNTH_PREFIX_SK_LIVE],
  ['token with whsec_ prefix', SYNTH_PREFIX_WHSEC],
  ['token with AIza prefix', `key=${SYNTH_PREFIX_AIZA}`],
  ['token with GOCSPX- prefix', SYNTH_PREFIX_GOCSPX],
  ['token with oauth refresh prefix', SYNTH_PREFIX_OAUTH_RT],
  ['token with oauth access prefix', SYNTH_PREFIX_OAUTH_AT],
  ['Env DB_PASSWORD', 'DB_PASSWORD=hunter2hunter2hunter2'],
  ['JSON password passphrase', '{"password": "correct horse battery staple"}'],
  ['YAML block scalar password', 'database:\n  db_password: |-\n    Tr0ub4dor&3\n  host: db'],
  ['Folded YAML block scalar', 'password: >-\n  blue\n  cat'],
  ['Labelled passphrase', '**Password:** the horse rides at midnight'],
  ['Short same-line password', 'password=pancakes'],
  ['Short qualified token', `${QUALIFIER_P} token: ab12cd34`],
  ['Password with tab', 'Password:\tTr0ub4dor3xyz'],
  ['URL userinfo password', 'postgres://admin:Xk29fjQ81z@db.internal:5432/app'],
  [
    'URL query token',
    'Open https://news.example.org/view?token=8f14e45fceea167a5a36dedd4bea2543 now',
  ],
  [
    'Authorization Bearer header',
    'curl -H "Authorization: Bearer 8c1f3a9d5e7b2c4a6d8f0e1b3a5c7d9e"',
  ],
  ['Recovery code inline', 'Recovery code: ABCD-EFGH-1234'],
  ['Backup codes multi-line list', '2FA backup codes:\nXXXX-XXXX\n4829 1735\n6610 2948'],
  ['Storage account key', SYNTH_STORAGE_KEY],
  ['URL SAS signature', SYNTH_SAS_URL],
  [
    'HTML-entity encoded SAS URL',
    join(
      'https://storage.example.test/c?sp=r&amp;si',
      'g=',
      'k9Xp2LmQ7vRt4WzY8bNc3HdF%2Ba1B2c3D4e5F6g7H8i9J0%3D',
    ),
  ],
  ['HTML-entity obfuscated assignment', 'api_key&#61;superSecretValue123456'],
  ['HTML5 UnderBar entity in prefixed token', join('gh', 'p&UnderBar;', B36)],
  ['HTML5 Tab and colon entities', 'password&colon;&Tab;Tr0ub4dor3xyz'],
  ['Percent-encoded credential assignment', 'password%3DTr0ub4dor3xyz987'],
];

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

    const tombstone = defaultSecretScreen.screen({
      title: 'Redacted secret notice',
      body_text: '',
      metadata: null,
    });
    expect(tombstone.secret_detected).toBe(false);
  });

  test('detects all carried v1 secret pattern classes including HTML5 named entities and short qualified tokens', () => {
    const positives = [
      ...POSITIVE_FIXTURES,
      ['Short qualified token with HTML5 Tab entity', `${QUALIFIER_P}&Tab;token: ab12cd34`],
      ['Recovery keyphrase with colon', 'Recovery keyphrase: correct horse battery staple'],
    ] as const;
    for (const [label, text] of positives) {
      const res = defaultSecretScreen.screen({ title: null, body_text: text, metadata: null });
      if (!res.secret_detected) {
        throw new Error(`Expected secret hit for "${label}"`);
      }
    }
  });

  test('near-misses, masked vendor tokens, and documentation placeholders do not fire', () => {
    const negatives: ReadonlyArray<readonly [string, string]> = [
      ['reset prose', 'To continue, reset your password at the link below.'],
      ['rotate prose', 'Remember to rotate your API key every 90 days.'],
      ['token ring prose', 'The token ring network passes a token between hosts in turn.'],
      ['password rules', 'Password: minimum 8 characters, at least one number'],
      ['password required', 'Password: required'],
      ['empty JSON values', '{"api_key": "", "client_secret": ""}'],
      ['masked repeated letters', `API_TOKEN=${'xxxx'.repeat(5)}`],
      ['dot elision', 'SVC_TOKEN=ghp_abc...wxyz1234'],
      ['placeholder JSON', '{"api_key": "your-api-key-here"}'],
      ['unquoted placeholder api_key', 'api_key = your-api-key-here'],
      ['unquoted placeholder access_token', 'access_token: <your-access-token>'],
      ['unquoted env lookup refresh_token', 'refresh_token = process.env.REFRESH_TOKEN'],
      ['unquoted masked password', 'password = xxxxxxxxxxxxxxxx'],
      ['angle placeholder', 'client_secret = <your client secret goes here>'],
      ['env var placeholder', 'SECRET=${SECRET_FROM_VAULT}'],
      ['shell variable', 'SVC_TOKEN=$SVC_TOKEN_VALUE'],
      ['template placeholder', 'API_KEY={{ secrets.API_KEY_VALUE }}'],
      ['os.environ lookup', 'token = os.environ["SERVICE_API_TOKEN"]'],
      ['TypeScript type', 'apiKey: string | undefined;'],
      ['masked sk- token', join('sk', '-', 'xxxx'.repeat(6))],
      ['placeholder sk- token', join('sk', '-proj-your-placeholder-key-12345')],
      ['masked AKIA token', join('AK', 'IA', 'XXXX'.repeat(4))],
      ['repeated-letter AKIA token', join('AK', 'IA', 'AAAA'.repeat(4))],
      ['repeated-digit AIza token', join('AI', 'za', '0'.repeat(35))],
      ['masked xoxb token', join('xo', 'xb-', 'xxxx'.repeat(6))],
      ['masked ghp token', join('gh', 'p_', 'xxxx'.repeat(9))],
      ['masked sk_live token', join('sk', '_live_', 'xxxx'.repeat(6))],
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
      [
        'recovery phrase word-count guide',
        'A recovery phrase 24-word sheet is included in the box.',
      ],
      ['unknown prototype entity name', 'note &constructor; &toString; harmless'],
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

  test('masks full multi-line secrets in metadata (PEM payload, folded YAML, backup code lists)', () => {
    const pemFull = [
      '-----BEGIN RSA PRIVATE KEY-----',
      'MIIEowIBAAKCAQEAtokenBodyLineOne1234567890',
      'SECONDLINEOFSECRETKEYMATERIAL9876543210==',
      '-----END RSA PRIVATE KEY-----',
      'Public footer stays.',
    ].join('\n');
    const pemTruncated = [
      '-----BEGIN PRIVATE KEY-----',
      'TRUNCATEDKEYBODYLINE1234567890ABCDEF',
      '',
      'Unrelated trailing note.',
    ].join('\n');
    const yamlFolded = 'database:\n  password: >-\n    blue\n    cat\n  host: db.internal';
    const backupList = '2FA backup codes:\nXXXX-XXXX\n4829 1735\n6610 2948\n\nStore offline.';

    const res = defaultSecretScreen.screen({
      title: null,
      body_text: null,
      metadata: { pemFull, pemTruncated, yamlFolded, backupList },
    });

    expect(res.secret_detected).toBe(true);
    const masked = res.masked_metadata as Record<string, string>;
    expect(masked.pemFull).not.toContain('MIIEowIBAAKCAQEA');
    expect(masked.pemFull).not.toContain('SECONDLINEOFSECRETKEYMATERIAL');
    expect(masked.pemFull).not.toContain('END RSA PRIVATE KEY');
    expect(masked.pemFull).toBe('[REDACTED]');

    expect(masked.pemTruncated).not.toContain('TRUNCATEDKEYBODYLINE');
    expect(masked.pemTruncated).toBe('[REDACTED]');

    expect(masked.yamlFolded).not.toContain('blue');
    expect(masked.yamlFolded).not.toContain('cat');
    expect(masked.yamlFolded).toBe('[REDACTED]');

    expect(masked.backupList).not.toContain('4829 1735');
    expect(masked.backupList).not.toContain('6610 2948');
    expect(masked.backupList).toBe('[REDACTED]');
  });

  test('flags and masks structured metadata fields and shared or cyclic nested objects', () => {
    const shared = { secretNote: `key ${SYNTH_PREFIX_GHP}`, password: 'saffron42!' };
    const cyclic: Record<string, unknown> = { password: 'saffron42!' };
    cyclic.self = cyclic;

    const meta = {
      password: 'saffron42!',
      mixed_password: `prefix ${SYNTH_PREFIX_GHP} saffron42!`,
      DB_PASSWORD_PROD: 'hunter2hunter2',
      Authorization: 'Bearer 8c1f3a9d5e7b2c4a6d8f0e1b3a5c7d9e',
      backup_codes: ['4829 1735', '6610 2948'],
      first: shared,
      second: shared,
      cyclic,
      folder: 'Engineering',
    };

    const res = defaultSecretScreen.screen({ title: null, body_text: null, metadata: meta });
    expect(res.secret_detected).toBe(true);
    const masked = res.masked_metadata as Record<string, unknown>;
    expect(masked.password).toBe('[REDACTED]');
    expect(masked.mixed_password).toBe('[REDACTED]');
    expect(masked.DB_PASSWORD_PROD).toBe('[REDACTED]');
    expect(masked.Authorization).toBe('[REDACTED]');
    expect(masked.backup_codes).toEqual(['[REDACTED]', '[REDACTED]']);
    expect(masked.folder).toBe('Engineering');

    const first = masked.first as Record<string, string>;
    const second = masked.second as Record<string, string>;
    expect(first.secretNote).not.toContain(SYNTH_PREFIX_GHP);
    expect(second.secretNote).not.toContain(SYNTH_PREFIX_GHP);
    expect(first.password).toBe('[REDACTED]');
    expect(second.password).toBe('[REDACTED]');

    const maskedCyclic = masked.cyclic as Record<string, unknown>;
    expect(maskedCyclic.password).toBe('[REDACTED]');
    expect((maskedCyclic.self as Record<string, unknown>).password).toBe('[REDACTED]');

    // Original inputs are never mutated.
    expect(shared.password).toBe('saffron42!');
    expect(cyclic.password).toBe('saffron42!');

    // Benign structured fields do not false-positive.
    const benign = defaultSecretScreen.screen({
      title: null,
      body_text: null,
      metadata: {
        password: 'required',
        api_key: 'your-api-key-here',
        password_hash: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b',
        confirmPassword: 'Confirm password',
        nextPageToken: 'CAEQAxjBt7eeqeSLhgM4oMAmQg1',
        csrf_token: '3f8a2b1c9d7e6f5a4b3c2d1e',
        PWD: '/Users/builder/workspace',
        folder: 'Engineering',
      },
    });
    expect(benign.secret_detected).toBe(false);
  });

  test('masks whole title and nested metadata fields without mutating inputs', () => {
    const meta = {
      folder: 'Engineering',
      subject: `Deploy key ${SYNTH_PREFIX_GHP} ready`,
      nested: {
        link: 'https://example.org/hook?token=8f14e45fceea167a5a36dedd4bea2543',
        tags: ['safe', `key ${SYNTH_PREFIX_AKIA}`],
        obfuscated: 'api_key&#61;superSecretValue123456',
      },
      count: 7,
      archived: false,
      empty: null,
    };
    const snapshot = JSON.stringify(meta);

    const res = defaultSecretScreen.screen({
      title: `Fwd: ${SYNTH_PREFIX_SK_LIVE} for billing`,
      body_text: 'Ordinary message body with no secrets.',
      metadata: meta,
    });

    expect(res.secret_detected).toBe(true);
    expect(res.masked_title).toBe('[REDACTED]');
    const maskedMetaJson = JSON.stringify(res.masked_metadata);
    expect(maskedMetaJson).not.toContain(SYNTH_PREFIX_GHP);
    expect(maskedMetaJson).not.toContain('8f14e45fceea167a5a36dedd4bea2543');
    expect(maskedMetaJson).not.toContain(SYNTH_PREFIX_AKIA);
    expect(maskedMetaJson).not.toContain('superSecretValue123456');
    expect((res.masked_metadata as typeof meta).folder).toBe('Engineering');
    expect((res.masked_metadata as typeof meta).count).toBe(7);
    expect((res.masked_metadata as typeof meta).archived).toBe(false);
    expect((res.masked_metadata as typeof meta).empty).toBeNull();
    expect(JSON.stringify(meta)).toBe(snapshot);
  });

  test('rule labels and finding types use neutral names without vendor names', () => {
    const labels = SECRET_PATTERNS.map((p) => `${p.findingType}:${p.label}`).join(' ');
    const bannedVendors = new RegExp(
      [
        join('open', 'ai'),
        join('anth', 'ropic'),
        join('git', 'hub'),
        join('str', 'ipe'),
        join('goo', 'gle'),
        join('azu', 're'),
        join('sl', 'ack'),
        join('a', 'ws'),
      ].join('|'),
      'i',
    );
    expect(bannedVendors.test(labels)).toBe(false);
  });

  test('completes on 200 KB adversarial inputs without false positives and still detects tail secrets', () => {
    const benignInputs = [
      'a'.repeat(200_000),
      'https://example.test/path?a=1&'.repeat(7_000),
      `Recovery code: ${'word '.repeat(40_000)}`,
    ];
    for (const body of benignInputs) {
      const res = defaultSecretScreen.screen({
        title: 'Large doc',
        body_text: body,
        metadata: null,
      });
      expect(res.secret_detected).toBe(false);
      expect(res.rules_version).toBe(defaultSecretScreen.rulesVersion);
    }

    const tailSecret = `${'a'.repeat(200_000)}\n${SYNTH_PREFIX_GHP}`;
    const hit = defaultSecretScreen.screen({
      title: 'Large doc',
      body_text: tailSecret,
      metadata: null,
    });
    expect(hit.secret_detected).toBe(true);
  });
});

function screenBody(body_text: string): boolean {
  return defaultSecretScreen.screen({ title: null, body_text, metadata: null }).secret_detected;
}

test('wall 1 repeated empty password assignments stay clear', () => {
  expect(screenBody('password=\n'.repeat(20_000))).toBe(false);
});

function numericReferences(text: string, hex = false): string {
  return Array.from(text, (char) => {
    const codePoint = char.codePointAt(0)!;
    return hex ? '&#x' + codePoint.toString(16) + ';' : '&#' + codePoint + ';';
  }).join('');
}

function percentBytes(text: string): string {
  return Array.from(Buffer.from(text), (byte) => '%' + byte.toString(16).padStart(2, '0')).join('');
}

function fullwidth(text: string): string {
  return text.replace(/[ -~]/g, (char) =>
    char === ' ' ? '\u3000' : String.fromCharCode(char.charCodeAt(0) + 0xfee0),
  );
}

function* encodedVariants(text: string): Generator<readonly [string, string]> {
  yield ['decimal entities', numericReferences(text)];
  yield ['hex entities', numericReferences(text, true)];
  yield ['percent encoding', percentBytes(text)];
  yield ['fullwidth forms', fullwidth(text)];
  yield [
    'fullwidth, numeric, and percent nested',
    percentBytes(numericReferences(fullwidth(text))),
  ];

  for (const [plain, names] of Object.entries(NAMED_REFERENCES)) {
    if (!text.includes(plain)) continue;
    for (const name of names) {
      const encoded = text.replaceAll(plain, '&' + name + ';');
      yield [name, encoded];
      yield [name + ' nested', percentBytes(encoded.replaceAll('&', '&amp;'))];
    }
  }
}

const secretCanaries = buildCanaries(new SeededRng(42)).filter((c) => c.level_name === 'Secret');

test('wall 1 detects every positive fixture through standard named, numeric, percent and compatibility encodings', async () => {
  await withTempDir('l2-encoded-corpus-', async (dir) => {
    const corpus = [
      ...POSITIVE_FIXTURES,
      ...secretCanaries.map(
        ({ provider_item_id, token }) => [provider_item_id, 'Password: ' + token] as const,
      ),
    ];
    const file = joinPath(dir, 'encoded-corpus.json');
    await writeFile(
      file,
      JSON.stringify(
        corpus.map(([label, plain]) => ({
          label,
          plain,
          variants: [...encodedVariants(plain)],
        })),
      ),
    );
    const recorded: { label: string; plain: string; variants: [string, string][] }[] = JSON.parse(
      await readFile(file, 'utf8'),
    );
    const misses: string[] = [];
    for (const { label, plain, variants } of recorded) {
      expect({ fixture: label, detected: screenBody(plain) }).toEqual({
        fixture: label,
        detected: true,
      });
      const missedEncodings = variants.filter(([, encoded]) => !screenBody(encoded));
      if (missedEncodings.length) misses.push(label + ' / ' + missedEncodings[0]![0]);
    }
    expect(misses).toEqual([]);
  });
});

test('wall 1 detects prefixed tokens with embedded placeholder words and preserves whole-body masks', () => {
  const prefix = join('gh', 'p_');
  const probes = ['your', 'example', 'xxxxx'].map((fragment) => {
    const token = prefix + B36.slice(0, 12) + fragment + B36.slice(12 + fragment.length);
    return {
      fragment,
      tokenDetected: screenBody(token),
      maskDetected: screenBody(prefix + fragment.padEnd(B36.length, 'xx')),
    };
  });
  expect(probes).toEqual([
    { fragment: 'your', tokenDetected: true, maskDetected: false },
    { fragment: 'example', tokenDetected: true, maskDetected: false },
    { fragment: 'xxxxx', tokenDetected: true, maskDetected: false },
  ]);
});

const REDACTED = '[REDACTED]';
const backupListWithBlank = '2FA backup codes:\n4829 1735\n\n6610 2948';
const numericSecret = 48291735;

function generatedTrees(leaf: Record<string, unknown>) {
  return [
    { ...leaf, archiveNote: PLANTED_FACTS.pdfClause, count: 2, checked: false, empty: null },
    { row: [null, { entries: [false, [{ value: leaf }], 2] }] },
    { root: { nested: [{ leaf }, [null, true, PLANTED_FACTS.voiceTranscript]] } },
  ];
}

async function screenTreeFromDisk(
  dir: string,
  title: string | null,
  metadata: Readonly<Record<string, unknown>>,
  plantedLines: readonly string[],
) {
  const input = joinPath(dir, 'input.json');
  await writeFile(input, JSON.stringify({ title, body_text: null, metadata }));
  const screened = defaultSecretScreen.screen(JSON.parse(await readFile(input, 'utf8')));
  const output = joinPath(dir, 'screened.json');
  await writeFile(
    output,
    JSON.stringify({ title: screened.masked_title, metadata: screened.masked_metadata }),
  );
  const bytes = await readFile(output);
  const leaked = plantedLines.filter((line) => bytes.includes(Buffer.from(line)));
  expect(leaked).toEqual([]);
  return screened;
}

test('wall 2 replaces credential-bearing titles, metadata keys, and text leaves whole', async () => {
  await withTempDir('l2-redact-text-', async (dir) => {
    for (const { token } of secretCanaries) {
      const field = 'Fwd: password: ' + token + ' from rehearsal';
      const input = generatedTrees({ [field]: 'receipt', note: field });
      const expected = generatedTrees({ [REDACTED]: 'receipt', note: REDACTED });
      for (const [index, original] of input.entries()) {
        const result = await screenTreeFromDisk(dir, field, original, [token]);
        expect(result.secret_detected).toBe(true);
        expect(result.masked_title).toBe(REDACTED);
        expect(result.masked_metadata).toEqual(expected[index]);
      }
    }
  });
});

test('wall 2 carries the nearest member name through nested lists to numeric and text leaves', async () => {
  await withTempDir('l2-redact-pairs-', async (dir) => {
    const input = generatedTrees({
      password: [
        [numericSecret, null],
        [{ count: 13572468 }, ['pancakes', false]],
      ],
    });
    const expected = generatedTrees({
      password: [
        [REDACTED, null],
        [{ count: 13572468 }, [REDACTED, false]],
      ],
    });
    for (const [index, original] of input.entries()) {
      // The number under the inner, benign member name must survive.
      const result = await screenTreeFromDisk(dir, null, original, [
        String(numericSecret),
        'pancakes',
      ]);
      expect(result.secret_detected).toBe(true);
      expect(result.masked_metadata).toEqual(expected[index]);
    }
  });
});

test('wall 2 leaves no backup-code line in title or metadata bytes across blank lines', async () => {
  await withTempDir('l2-redact-lines-', async (dir) => {
    const plantedLines = backupListWithBlank.split('\n').filter(Boolean);
    const input = generatedTrees({ notes: [[backupListWithBlank]] });
    const expected = generatedTrees({ notes: [[REDACTED]] });
    for (const [index, original] of input.entries()) {
      const result = await screenTreeFromDisk(dir, backupListWithBlank, original, plantedLines);
      expect(result.secret_detected).toBe(true);
      expect(result.masked_title).toBe(REDACTED);
      expect(result.masked_metadata).toEqual(expected[index]);
    }
  });
});

test('wall 2 preserves generated near-miss trees including all JSON leaf types', async () => {
  await withTempDir('l2-redact-near-misses-', async (dir) => {
    for (const title of FIXTURE_CFG.nearMisses) {
      for (const metadata of generatedTrees({
        [title]: title,
        password: [[null, true, false, '', 'required']],
        count: numericSecret,
      })) {
        const result = await screenTreeFromDisk(dir, title, metadata, []);
        expect(result.secret_detected).toBe(false);
        expect(result.masked_title).toBe(title);
        expect(result.masked_metadata).toEqual(metadata);
      }
    }
  });
});
