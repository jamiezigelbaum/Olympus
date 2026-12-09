// Carried v1 regression suite for `secrets/patterns.ts`
// (from `v1-archive:test/content-policy-secrets.test.ts`, adapted only for v2 names
// and Named Difference (d) dropping unfiltered `LEGACY_CREDENTIAL_ASSIGNMENT`).
//
// Provider-shaped fixtures are assembled at run time so this file holds no literal
// that a secret scanner would mistake for a real token.

import { readFile, writeFile } from 'node:fs/promises';
import { join as joinPath } from 'node:path';
import { describe, expect, test, withTempDir } from '../../../testkit.ts';
import { SECRET_PATTERNS, defaultSecretScreen, hasSecretPatternHit } from '../src/secrets/index.ts';

const join = (...parts: string[]): string => parts.join('');
const B36 = 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8';
const B24 = 'k9Xp2LmQ7vRt4WzY8bNc3HdF';

const VCS_TOKENS = {
  ghp: join('gh', 'p_', B36),
  gho: join('gh', 'o_', B36),
  ghu: join('gh', 'u_', B36),
  ghs: join('gh', 's_', B36),
  ghr: join('gh', 'r_', B36),
  pat: join(
    'git',
    'hub_pat_',
    '11ABCDEFG0aBcDeFgHiJkL_',
    'mNoPqRsTuVwXyZ0123456789aBcDeFgHiJkLmNoPq',
  ),
};
const PAYMENT_SK = join('sk', '_live_', B24);
const PAYMENT_RK = join('rk', '_live_', B24);
const PREFIXED_API_KEY = join('AI', 'za', 'SyA1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q');
const PREFIXED_CLIENT_SECRET = join('GOC', 'SPX-', 'aB3dE5fG7hJ9kL1mN3pQ5rS7tU9v');
const PREFIXED_REFRESH = join(
  '1/',
  '/0',
  'gAbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_AbCdEfGhIjKlMnOpQrStUvWx',
);
const PREFIXED_ACCESS = join('ya', '29.', 'a0AfH6SMBq1w2e3r4t5y6u7i8o9p0');
const PREFIXED_SK = join('sk', '-ant-', 'api03-', 'Ab1Cd2Ef3Gh4Ij5Kl6Mn7Op8Qr9St0Uv1Wx2Yz3');
const B64_64 = 'k9Xp2LmQ7vRt4WzY8bNc3HdFa1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8s9T0';
const STORAGE_CONN = join(
  'DefaultEndpointsProtocol=https;AccountName=mystorage;Account',
  'Key=',
  B64_64,
  '==',
  ';EndpointSuffix=core.windows.net',
);
const BUS_CONN = join(
  'Endpoint=sb://ns.servicebus.windows.net/;SharedAccessKeyName=RootManageSharedAccessKey;Shared',
  'AccessKey=',
  B64_64.slice(0, 43),
  '=',
);
const SAS_URL = join(
  'https://mystorage.blob.core.windows.net/files/report.pdf?sv=2022-11-02&ss=b&srt=co&sp=r&se=2026-12-31T00:00:00Z&spr=https&si',
  'g=',
  'k9Xp2LmQ7vRt4WzY8bNc3HdF%2Ba1B2c3D4e5F6g7H8i9J0%3D',
);

function screenFlags(text: string): boolean {
  return defaultSecretScreen.screen({ title: null, body_text: text, metadata: null })
    .secret_detected;
}

function hitLabels(text: string): string[] {
  return SECRET_PATTERNS.filter((spec) => hasSecretPatternHit(text, spec)).map((s) => s.label);
}

function hitFindingTypes(text: string): string[] {
  return [
    ...new Set(
      SECRET_PATTERNS.filter((spec) => hasSecretPatternHit(text, spec)).map((s) => s.findingType),
    ),
  ];
}

const POSITIVES: Array<[string, string]> = [
  [
    'query string token',
    'Open https://news.example.org/view?token=8f14e45fceea167a5a36dedd4bea2543 in your browser',
  ],
  ['sig short', 'https://example.com/share?sig=abc123'],
  ['DB_PASSWORD env', 'DB_PASSWORD=hunter2hunter2hunter2'],
  ['PAYMENT_API_KEY env', `PAYMENT_API_KEY=${PAYMENT_SK}`],
  ['VCS_TOKEN env', `VCS_TOKEN=${VCS_TOKENS.ghp}`],
  ['*_SECRET env', 'JWT_SECRET=4f9a2c7e1b8d3a6f5e0c9b7a'],
  ['export with quotes', `export SERVICE_API_KEY="${PREFIXED_SK}"`],
  ['secret access key env', 'CLOUD_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY'],
  ['camelCase key', 'const config = { clientSecret: "n3v3rR3al-secretValue" }'],
  ['HTTP header key', 'x-api-key: 8c1f3a9d5e7b2c4a6d8f0e1b3a5c7d9e'],
  ['CLI flag', 'mytool login --password=Tr0ub4dor3xyz987'],
  ['JSON client_secret', `{"client_secret": "${PREFIXED_CLIENT_SECRET}"}`],
  ['JSON password', '{"user": "me", "password": "correcthorsebatterystaple"}'],
  ['JSON password with spaces', '"password": "correct horse battery staple"'],
  ['JSON refresh_token', `{"refresh_token": "${PREFIXED_REFRESH}"}`],
  ['JSON access_token', '{"access_token":"ya29.not-a-real-token-but-long-enough"}'],
  ['YAML password', 'database:\n  password: s3cr3tValue99\n  host: db'],
  ['YAML api_key', 'api_key: abcdef123456ghijkl'],
  ['spaced keyword', 'Access Token = 7f3d9a1c5b8e2d4f6a0c'],
  ['bare secret with credential shape', 'secret: 4f9a2c7e1b8d3a6f5e0c9b7a'],
  ['bare token with credential shape', 'token: 4f9a2c7e1b8d3a6f5e0c9b7a'],
  ['Password with spaces', 'Password: correct horse battery staple'],
  ['wifi password with spaces', 'Wi-Fi password: purple monkey dishwasher 99'],
  ['markdown bold label', '**Password:** correct horse battery staple'],
  ['password on the next line', 'Your password:\nTr0ub4dor&3xample'],
  ['password that starts with my-', 'password: my-monkey-1234'],
  ['short password with shape', 'Password: P@ssw0rd1'],
  ['prefixed ghp_', `see ${VCS_TOKENS.ghp} for the bot`],
  ['prefixed gho_', VCS_TOKENS.gho],
  ['prefixed ghu_', VCS_TOKENS.ghu],
  ['prefixed ghs_', VCS_TOKENS.ghs],
  ['prefixed ghr_', VCS_TOKENS.ghr],
  ['prefixed fine-grained', VCS_TOKENS.pat],
  ['prefixed sk_live_', `charge with ${PAYMENT_SK}`],
  ['prefixed rk_live_', PAYMENT_RK],
  ['prefixed API key', `key=${PREFIXED_API_KEY}`],
  ['prefixed OAuth client secret', PREFIXED_CLIENT_SECRET],
  ['prefixed refresh token', PREFIXED_REFRESH],
  ['prefixed access token', PREFIXED_ACCESS],
  ['prefixed sk- key', `client uses ${PREFIXED_SK}`],
  ['prefixed access key id', join('AK', 'IA', 'ABCDEFGHIJKLMNOP')],
  ['private key header', join('-----BEGIN OPENSSH ', 'PRIVATE KEY-----')],
  ['prefixed workspace token', join('xo', 'xb-', '1234567890-abcdefghijklmnop')],
  ['URL with password', 'postgres://admin:Xk29fjQ81z@db.internal:5432/app'],
  ['Authorization Bearer', 'curl -H "Authorization: Bearer 8c1f3a9d5e7b2c4a6d8f0e1b3a5c7d9e"'],
  ['password with a leading @', 'password=@Moonlight927!'],
  ['password as a dotted passphrase', 'password=correct.horse.battery.staple'],
  ['env password as a dotted passphrase', 'DB_PASSWORD=correct.horse.battery.staple'],
  ['short env password', 'DB_PASSWORD=H8!tQ2v'],
  ['bare-word password', 'password=pancakes'],
  ['bare-word password in YAML', 'database:\n  password: pancakes\n  host: db'],
  ['export with a short quoted password', "export DB_PASSWORD='H8!tQ2v'"],
  ['PWD key', 'export DB_PWD=Tr0ub4d'],
  ['PASSWD key', 'LDAP_PASSWD=Tr0ub4dor'],
  ['SECRET key, short value', 'APP_SECRET=pancake9'],
  ['TOKEN key, short value', 'SERVICE_TOKEN=abc123xy'],
  ['ADO.NET Pwd', 'Server=db;User Id=app;Pwd=Tr0ub4dor;Encrypt=true'],
  ['Java properties password', 'spring.datasource.password=pancakes'],
  ['JSON password with ordinary words', '{"password": "the horse rides at midnight"}'],
  ['JSON passphrase with ordinary words', '{"passphrase": "I am the walrus and you are not"}'],
  ['JSON secret with words', '{"secret": "my grandmother sings at dawn"}'],
  ['credential word inside a passphrase', '{"passphrase": "the secret garden gate"}'],
  ['labelled passphrase with a trailing note', 'Password: pancakes (streaming)'],
  ['short labelled password', 'Password: hunter2'],
  ['YAML quoted password', 'password: "letmein99"'],
  ['TOML passphrase with words', 'passphrase = "orange blue tiger"'],
  ['quoted bare word', 'secret = "pancakes"'],
  ['labelled passphrase with ordinary words', 'Password: the horse rides at midnight'],
  ['labelled bold passphrase with ordinary words', '**Password:** the horse rides at midnight'],
  ['block scalar |-', 'password: |-\n  s3cr3t-value-9'],
  ['block scalar |', 'password: |\n  hunter2hunter2'],
  ['block scalar >', 'password: >\n  pancakes-pancakes'],
  ['block scalar >-', 'password: >-\n  Tr0ub4dor&3'],
  ['block scalar |+', 'password: |+\n  Tr0ub4dor&3\n'],
  ['block scalar with a comment', 'password: | # keep out\n  Tr0ub4dor&3'],
  ['block scalar, nested key', 'database:\n  db_password: |-\n    Tr0ub4dor&3\n  host: db'],
  ['block scalar passphrase with words', 'passphrase: |-\n  the horse rides at midnight'],
  ['block scalar, # glued to text is data', 'password: |-\n  #Sunrise42!'],
  [
    'block scalar, # data with a comment line before it',
    'password: |\n  # keep out\n  #Sunrise42!',
  ],
  ['block scalar, comment line before the data', 'password: |\n  # keep out\n  Tr0ub4dor&3'],
  ['folded block scalar over two lines', 'password: >-\n  blue\n  cat'],
  ['literal block scalar over two lines', 'password: |\n  blue\n  cat'],
  [
    'folded block scalar over three lines',
    'db:\n  passphrase: >\n    red\n    fox\n    jumps\n  host: db',
  ],
  ['folded block scalar, CRLF', 'password: >-\r\n  blue\r\n  cat\r\n'],
  ['folded block scalar, blank line between', 'password: >-\n  blue\n\n  cat'],
  ['folded block scalar, secret key', 'client_secret: >-\n  tiger\n  lily'],
  ['short labelled passphrase', 'Password: blue cat'],
  ['short labelled passphrase, bold', '**Password:** red fox'],
  ['short labelled passphrase, bulleted', '- Wi-Fi password: tiger lily'],
  ['short labelled passphrase, Passphrase', 'Passphrase: blue cat'],
  ['short labelled single-word passphrase', 'Passphrase: tiger9'],
  ['block scalar after a blank line', 'client_secret: |\n\n  4f9a2c7e1b8d3a6f5e0c9b7a'],
  ['block scalar, CRLF', 'password: |-\r\n  s3cr3t-value-9\r\n'],
  ['storage connection string', STORAGE_CONN],
  ['service bus connection string', BUS_CONN],
  ['SAS signature URL', SAS_URL],
  ['AccountKey on its own line', join('Account', 'Key=', B64_64, '==')],
  [
    'SAS in an escaped URL',
    join(
      'https://acct.blob.core.windows.net/c?sp=r&amp;si',
      'g=',
      'k9Xp2LmQ7vRt4WzY8bNc3HdF%2Ba1B2c3D4e5F6g7H8i9J0%3D',
    ),
  ],
];

// Named difference (d): v1 kept these solely via unfiltered LEGACY_CREDENTIAL_ASSIGNMENT;
// v2 clears them as placeholders, masks, code lookups, or file paths.
const DROPPED_LEGACY_FALSE_POSITIVES: Array<[string, string]> = [
  ['mask of 20 stars', 'password: ********************'],
  ['YOUR_API_KEY', 'export API_KEY=YOUR_API_KEY'],
  ['my_api_key placeholder', 'api_key=my_api_key_value'],
  ['example literal', 'api_key=example_api_key_value'],
  ['process.env', 'const password = process.env.DB_PASSWORD_VALUE;'],
  ['function call', 'const password = getPasswordFromVault(request);'],
  ['property chain', 'password: user.password'],
  ['type annotation', 'password: Optional[str] = None'],
  ['field name value', 'password: password_confirmation'],
  ['path value', 'password: /run/secrets/db_password'],
  ['python format', 'password: %(password_value)s'],
];

const RECOVERY_CODES: Array<[string, string]> = [
  ['recovery code', 'Recovery code: ABCD-EFGH-1234'],
  ['recovery code, sentence', 'Your recovery code is 7Q4M-K2PX-9WZC'],
  ['bold recovery key', '**Recovery key:** H3KD-82LM-QP4X-7RTV-W9NB-C5YZ'],
  ['backup codes inline', 'Backup codes: 4829 1735, 6610 2948, 3057 8146'],
  [
    'backup codes, list below',
    [
      'Account 2FA backup codes:',
      '',
      'a1b2c-3d4e5',
      'f6a7b-8c9d0',
      '1e2f3-a4b5c',
      'd6e7f-8a9b0',
      'c1d2e-3f4a5',
      'b6c7d-8e9f0',
      'a2b3c-4d5e6',
      'f7a8b-9c0d1',
    ].join('\n'),
  ],
  [
    'backup verification codes, numbered list',
    [
      'Account backup verification codes',
      'Backup codes:',
      '1. 4829 1735    2. 6610 2948',
      '3. 3057 8146    4. 9921 4470',
      '5. 1184 6203    6. 7745 0391',
      '7. 5506 8812    8. 2239 1657',
      '9. 8870 3324   10. 6412 9958',
    ].join('\n'),
  ],
  ['recovery_codes key', 'recovery_codes = 39fk2-ma81q'],
  ['quoted recovery code', 'Recovery code: "ABCD-EFGH-1234"'],
  ['backticked recovery code', 'Recovery code: `ABCD-EFGH-1234`'],
  ['masked first code, live codes after', 'Backup codes: XXXX-XXXX, 4829 1735'],
  ['masked first line, live codes below', 'Backup codes:\nXXXX-XXXX\n4829 1735\n6610 2948'],
  [
    'prose on the label line, codes below',
    'Backup codes: keep these offline\n4829 1735\n6610 2948',
  ],
];

const NEGATIVES: Array<[string, string]> = [
  ['reset prose', 'To continue, reset your password at the link below.'],
  ['rotate prose', 'Remember to rotate your API key every 90 days.'],
  ['token prose', 'The token ring network passes a token between hosts in turn.'],
  ['secret prose', 'Secret: the recipe lives in the red cookbook on the second shelf.'],
  ['password prose label', 'Password: please enter your password to sign in'],
  ['password rules', 'Password: minimum 8 characters, at least one number'],
  ['password required', 'Password: required'],
  ['hint prose', 'Your password was changed on Tuesday; contact support if that was not you.'],
  ['token explanation', 'Token: the system issues a token for each session'],
  ['password nothing after', 'password: '],
  ['password nothing, end', 'Password:'],
  ['empty quotes', 'password: ""'],
  ['short quoted', '"password": "abc"'],
  ['empty JSON value', '{"api_key": "", "client_secret": ""}'],
  ['repeated-x mask', `API_TOKEN=${'xxxx'.repeat(5)}`],
  ['dot elision', 'VCS_TOKEN=ghp_abc...wxyz1234'],
  ['your-api-key-here', '{"api_key": "your-api-key-here"}'],
  ['angle placeholder', 'api_key: <token>'],
  ['angle long placeholder', 'client_secret = <your client secret goes here>'],
  ['env var placeholder', 'SECRET=${SECRET_FROM_VAULT}'],
  ['shell variable', 'VCS_TOKEN=$VCS_TOKEN_VALUE'],
  ['template placeholder', 'API_KEY={{ secrets.API_KEY_VALUE }}'],
  ['os.environ', 'token = os.environ["SERVICE_API_TOKEN"]'],
  ['os.getenv call', 'password = os.getenv("DB_PASSWORD_VALUE")'],
  ['model field call', 'token = models.CharField(max_length=40)'],
  ['CI actions secret', 'with:\n  token: ${{ secrets.DEPLOY_PAT }}'],
  ['TypeScript type', 'apiKey: string | undefined;'],
  ['token field name', 'token: access-token-header'],
  ['url value', 'token: https://auth.example.com/oauth/token'],
  ['payment placeholder', 'PAYMENT_API_KEY=sk_live_YOUR_KEY_HERE'],
  ['masked vcs token', join('gh', 'p_', 'xxxx'.repeat(9))],
  ['masked payment key', join('sk', '_live_', 'xxxx'.repeat(6))],
  ['Authorization placeholder', 'Authorization: Bearer <token>'],
  ['Authorization env', 'Authorization: Bearer $ACCESS_TOKEN_VALUE'],
  ['url placeholder password', 'postgres://user:password@localhost:5432/app'],
  ['url placeholder variable', 'postgres://admin:${DB_PASSWORD}@db/app'],
  ['password_hash key', 'password_hash: 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b'],
  ['max_tokens', 'max_tokens: 4096000000000'],
  ['token_type', 'token_type: authentication'],
  ['page token', 'nextPageToken: CAEQAxjBt7eeqeSLhgM4oMAmQg1'],
  ['csrf token', 'csrf_token: 3f8a2b1c9d7e6f5a4b3c2d1e'],
  ['bare secret all letters', 'secret: authentication-provider'],
  ['bare token all letters', 'token: authentication'],
  ['const to identifier', 'const sessionToken = authenticationToken;'],
  ['let to identifier', 'let refreshedToken = previousRefreshToken;'],
  ['member to identifier', 'this.sessionToken = authenticationToken;'],
  ['keyword argument', 'login(password=pwValue)'],
  ['MAX_TOKENS', 'MAX_TOKENS=128000'],
  ['TOKEN_TYPE', 'TOKEN_TYPE=Bearer'],
  ['PWD is the working directory', 'PWD=/Users/me/Code/Olympus'],
  ['PASSWORD_FILE', 'PASSWORD_FILE=/run/secrets/db_password'],
  ['TOKENIZERS_PARALLELISM', 'TOKENIZERS_PARALLELISM=false'],
  ['PASSWORD_MIN_LENGTH', 'PASSWORD_MIN_LENGTH=12345678'],
  ['password heading', 'Password: security guidelines'],
  ['UI label', '"password": "Enter your password"'],
  ['UI label, forgot', '{"forgotPassword": "Forgot password?"}'],
  ['UI label, confirm', '{"confirmPassword": "Confirm password"}'],
  ['password rules in JSON', '{"password": "Password must be at least 8 characters"}'],
  ['block scalar placeholder', 'password: |-\n  ${DB_PASSWORD}'],
  ['block scalar redacted', 'password: |\n  <redacted>'],
  ['block scalar not indented', 'password: |\nnext_key: s3cr3t-value-here'],
  ['block scalar comment', 'password: |\n  # set this in the vault'],
  ['block scalar empty', 'password: |-\n'],
  ['block scalar mask', 'password: >-\n  ********'],
  ['block scalar, only comment lines', 'password: |\n  #\n  # nothing here'],
  ['block scalar, placeholder on a later line', 'password: >-\n  blue\n  ${DB_PASSWORD}'],
  ['block scalar, the next key is not part of it', 'db:\n  password: >-\n      blue\n  cat: dog'],
  ['block scalar, a short first line alone', 'password: |\n  blue'],
  [
    'block scalar, instruction text',
    'password: >-\n  Please set this in the vault\n  before you deploy',
  ],
  ['label: reset', 'Password: reset'],
  ['label: forgotten?', 'Password: forgotten?'],
  ['label: Forgotten?', 'Password: Forgotten?'],
  ['label: Reset!', 'Password: Reset!'],
  ['label: try again', 'Password: try again'],
  ['label: not set', 'Password: not set'],
  ['label: reset link', 'Password: reset link'],
  ['label: not required', 'Password: not required'],
  ['label: sign in', 'Password: sign in'],
  ['label: enter it', 'Password: enter it'],
  ['label: single word, short', 'Password: blue'],
  ['env: forgotten?', 'DB_PASSWORD=forgotten?'],
  ['AccountKey placeholder', 'AccountName=mystorage;AccountKey=<your account key>'],
  ['AccountKey short', 'AccountKey=abc123'],
  ['AccountKey masked', `AccountKey=${'xxxx'.repeat(22)}`],
  ['AccountKey variable', 'AccountKey=${STORAGE_KEY}'],
  ['sig not a query parameter', 'the sig=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa was in the text'],
];

const NOT_RECOVERY_CODES: Array<[string, string]> = [
  ['code of conduct', 'Please read the recovery code of conduct before the meeting.'],
  ['postal code', 'postal code: 12345'],
  ['login code', 'Login code: 12345'],
  ['verification code', 'Your verification code is 482913'],
  ['area code', 'Call the office, area code 617.'],
  ['zip code', 'zip code: 02139'],
  ['source code', 'source code: see repo'],
  ['recovery codes prose', 'Recovery codes: keep them somewhere safe, offline.'],
  ['backup codes required', 'A backup code is required to sign in without your phone.'],
  ['recovery code mask', 'Recovery code: XXXX-XXXX-XXXX'],
  ['recovery code word with a digit', 'Recovery codes: 2fa-enabled accounts only'],
  [
    'backup codes heading then prose',
    'Backup codes:\nGenerate them from the security settings page.',
  ],
];

const PLACEHOLDER_VALUES = [
  '<password>',
  '${DB_PASSWORD}',
  '$DB_PASSWORD',
  '$db_password',
  '%DB_PASSWORD%',
  '{{ db_password }}',
  '{{DB_PASSWORD}}',
  '********',
  'xxxxxxxx',
  '........',
  'changeme',
  'password',
  'your_password',
  'example',
  'REDACTED',
  'null',
  'none',
  'true',
  'false',
  'NULL',
  'None',
  'True',
  'False',
];

describe('v1 carried regression suite: positives and finding types', () => {
  test('catches every carried v1 positive credential shape', () => {
    const misses = POSITIVES.filter(([, text]) => !screenFlags(text)).map(([name]) => name);
    expect(misses).toEqual([]);
  });

  test('new shapes reuse the five finding types', () => {
    const allowed = new Set([
      'private_key_material',
      'prefixed_access_key_id',
      'prefixed_workspace_token',
      'api_secret_token',
      'credential_assignment',
    ]);
    for (const [, text] of POSITIVES) {
      const types = hitFindingTypes(text);
      expect(types.length).toBeGreaterThan(0);
      for (const kind of types) expect(allowed.has(kind)).toBe(true);
    }
    expect(hitFindingTypes('DB_PASSWORD=hunter2hunter2hunter2')).toEqual(['credential_assignment']);
    expect(hitFindingTypes(VCS_TOKENS.ghp)).toEqual(['api_secret_token']);
    expect(hitFindingTypes(PREFIXED_SK)).toEqual(['api_secret_token']);
  });

  test('finds a credential inside a long document', () => {
    const filler = 'The quarterly planning notes cover hiring, budget and the garden plan. '.repeat(
      200,
    );
    const text = `${filler}\nservice config\nDB_PASSWORD=hunter2hunter2hunter2\n${filler}`;
    expect(hitFindingTypes(text)).toEqual(['credential_assignment']);
  });

  test('non-assignment prefixed and private-key shapes remain detected', () => {
    for (const text of [
      join('-----BEGIN RSA ', 'PRIVATE KEY-----'),
      join('-----BEGIN ', 'PRIVATE KEY-----'),
      join('-----BEGIN ENCRYPTED ', 'PRIVATE KEY-----'),
      join('AK', 'IA', 'ABCDEFGHIJKLMNOP'),
      join('xo', 'xp-', '1234567890-abcdefghijklmnop'),
      join('xo', 'xs-', 'abcdefghijklmnopqrstuvwxyz'),
      join('s', 'k-', 'abcdefghijklmnopqrstuvwxyz'),
      join('s', 'k-', 'proj-abcdefghij_klmnopqrstuvwxyz'),
    ]) {
      expect(screenFlags(text)).toBe(true);
    }
  });
});

describe('v1 carried regression suite: recovery and backup codes', () => {
  test('catches every carried v1 recovery and backup code fixture', () => {
    for (const [name, text] of RECOVERY_CODES) {
      expect([name, screenFlags(text)]).toEqual([name, true]);
      expect(hitLabels(text)).toContain('recovery_code');
    }
  });

  test('clears every non-recovery code fixture', () => {
    const falsePositives = NOT_RECOVERY_CODES.filter(([, text]) => screenFlags(text)).map(
      ([name]) => name,
    );
    expect(falsePositives).toEqual([]);
  });
});

describe('v1 carried regression suite: near-misses, placeholders, and named differences', () => {
  test('clears every carried v1 negative fixture and ordinary prose', () => {
    const falsePositives = NEGATIVES.filter(([, text]) => screenFlags(text)).map(([name]) => name);
    expect(falsePositives).toEqual([]);

    const doc = [
      'Meeting notes: we agreed the password policy needs a review, and that every API key',
      'should be rotated. The access token flow is described in the wiki. Ask the admin to',
      'reset the client secret in the console. Tokens expire after an hour.',
    ].join('\n');
    expect(screenFlags(doc)).toBe(false);
    expect(screenFlags('The school visit is May 8, 2026 at 9:30 AM.')).toBe(false);
  });

  test('named difference (d): legacy placeholder/code/path assignments stay clear in v2', () => {
    const falsePositives = DROPPED_LEGACY_FALSE_POSITIVES.filter(([, text]) =>
      screenFlags(text),
    ).map(([name]) => name);
    expect(falsePositives).toEqual([]);
  });

  test('placeholders stay clear under every key shape and empty values never fire', () => {
    const falsePositives: string[] = [];
    for (const placeholder of PLACEHOLDER_VALUES) {
      for (const text of [
        `DB_PASSWORD=${placeholder}`,
        `export DB_PASSWORD=${placeholder}`,
        `DB_PASSWORD="${placeholder}"`,
        `API_TOKEN=${placeholder}`,
        `APP_SECRET='${placeholder}'`,
        `{"password": "${placeholder}"}`,
        `{"client_secret": "${placeholder}"}`,
        `passphrase = "${placeholder}"`,
        `password: |-\n  ${placeholder}`,
        `db:\n  password: ${placeholder}`,
        `Password: ${placeholder}`,
        `password = ${placeholder}`,
      ]) {
        if (screenFlags(text)) falsePositives.push(text);
      }
    }
    for (const text of [
      'DB_PASSWORD=',
      'DB_PASSWORD=\nHOST=db',
      'DB_PASSWORD=""',
      "DB_PASSWORD=''",
      'password:\n',
      '{"password": ""}',
    ]) {
      if (screenFlags(text)) falsePositives.push(text);
    }
    expect(falsePositives).toEqual([]);
  });
});

describe('v1 carried regression suite: adversarial inputs stay linear', () => {
  const casesAt = (N: number): Array<[string, string]> => [
    ['closing-bracket run after a value', `password=a${')'.repeat(N)}z`],
    ['dot run after a value', `password=a${'.'.repeat(N)}z`],
    ['mixed trailing punctuation', `password=a${';,)]}.'.repeat(N / 6)}z`],
    ['comma run', `DB_PASSWORD=a${','.repeat(N)}z`],
    ['equals run', '='.repeat(N)],
    ['keyword then equals run', `password${'='.repeat(N)}`],
    ['colon run', ':'.repeat(N)],
    ['keyword then spaces', `password${' '.repeat(N)}z`],
    ['keyword colon then newlines', `password:${'\n'.repeat(N)}z`],
    ['repeated keyword colon', 'password:'.repeat(N / 9)],
    ['repeated keyword equals space', 'password= '.repeat(N / 10)],
    ['repeated token key then equals', `${'TOKEN'.repeat(N / 5)}=`],
    ['unclosed quote after keyword', `password: "${'a'.repeat(N)}`],
    ['backslash run in a quote', `password: "${'\\'.repeat(N)}`],
    ['word run after a label', `Password: ${'horse '.repeat(N / 6)}`],
    ['block scalar header, many blank lines', `password: |\n${' \n'.repeat(N / 2)}`],
    ['folded block scalar over very many lines', `password: >-\n${'  blue\n'.repeat(N / 7)}`],
    ['AccountKey then a long base64 run', `AccountKey=${'A'.repeat(N)}`],
    ['sig then a long run', `?sig=${'a'.repeat(N)}`],
    ['url userinfo run', `postgres://a:${'b'.repeat(N)}`],
    ['Authorization run', `Authorization: Bearer ${'a'.repeat(N)}`],
    ['backup label then spaces', `backup${' '.repeat(N)}x`],
    ['recovery code then a long hyphen run', `Recovery code: ${'a1-'.repeat(N / 3)}`],
    ['recovery code then blank lines', `Recovery code:${'\n'.repeat(N)}1234-5678`],
    ['prefixed token long mask run', `ghp_${'xxxx'.repeat(N / 4)}z`],
  ];

  test('completes all adversarial shapes cleanly without backtracking blowups', () => {
    const N = 100_000;
    for (const [name, text] of casesAt(N)) {
      const started = performance.now();
      screenFlags(text);
      const elapsedMs = performance.now() - started;
      expect([name, elapsedMs < 2000]).toEqual([name, true]);
    }
  });
});

// Previous floor and cross-product from v1-archive:test/content-policy-secrets.test.ts.
const OLD_FLOOR: RegExp[] = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{20,}\b/g,
  /\bsk-[A-Za-z0-9_-]{20,}\b/g,
  /\b(api[_ -]?key|access[_ -]?token|refresh[_ -]?token|client[_ -]?secret|password)\b\s*[:=]\s*['"]?[^'"\s]{12,}/gi,
];

function oldFloorFlags(text: string): boolean {
  return OLD_FLOOR.some((pattern) => {
    pattern.lastIndex = 0;
    return pattern.test(text);
  });
}

test('v1 assignment shape x separator x value stays Secret except for named differences', async () => {
  const keywords = [
    'api key',
    'api_key',
    'api-key',
    'apikey',
    'API_KEY',
    'Api Key',
    'access token',
    'access_token',
    'access-token',
    'accesstoken',
    'ACCESS_TOKEN',
    'refresh token',
    'refresh_token',
    'refreshtoken',
    'client secret',
    'client_secret',
    'clientsecret',
    'CLIENT_SECRET',
    'password',
    'Password',
    'PASSWORD',
  ];
  const separators = [': ', ':', '=', ' = ', ' : ', '= "', ": '", ':\n  ', '=\t', '="'];
  const values = [
    '@Moonlight927!',
    'correct.horse.battery.staple',
    'user.passwordValue',
    '********************',
    'xxxxxxxxxxxxxxxx',
    '${SOME_VARIABLE_X}',
    '<your-token-here>',
    'process.env.DB_PASSWORD_VALUE',
    'https://auth.example.com/x',
    '/run/secrets/db_password',
    'YOUR_API_KEY_HERE',
    'changeme-changeme',
    'getPasswordFromVault(request)',
    'authentication-provider',
    'abcdefghijkl',
    '12345678901234',
    '%(password_value)s',
    'Optional[str]',
    'password_confirmation',
    'null,null,null,null',
    '$HOME/.secret/pw',
    '(hidden-by-admin)',
    '{{secrets.PW_VALUE}}',
    'example_api_key_value',
    '....................',
  ];

  // Named difference (d): without the unfiltered assignment rule, these values
  // stay clear under every key/separator combination in the carried matrix.
  const legacyOnlyValues = new Set([
    'user.passwordValue',
    '********************',
    'xxxxxxxxxxxxxxxx',
    '${SOME_VARIABLE_X}',
    '<your-token-here>',
    'process.env.DB_PASSWORD_VALUE',
    'https://auth.example.com/x',
    '/run/secrets/db_password',
    'YOUR_API_KEY_HERE',
    'changeme-changeme',
    'getPasswordFromVault(request)',
    '%(password_value)s',
    'Optional[str]',
    'password_confirmation',
    '$HOME/.secret/pw',
    '{{secrets.PW_VALUE}}',
    'example_api_key_value',
    '....................',
  ]);

  // Named difference (d) also exposes v1's existing quoted-value parsing:
  // these values depended on the unfiltered rule only under an unclosed quote.
  const openQuotes = new Set(['= "', ": '", '="']);
  const legacyOnlyWhenUnclosed = new Set([
    '@Moonlight927!',
    'correct.horse.battery.staple',
    'authentication-provider',
    'abcdefghijkl',
    '12345678901234',
    'null,null,null,null',
    '(hidden-by-admin)',
  ]);

  await withTempDir('l2-v1-assignments-', async (dir) => {
    const cases: { text: string; expected: boolean }[] = [];
    for (const keyword of keywords) {
      for (const separator of separators) {
        for (const value of values) {
          const text = `${keyword}${separator}${value}`;
          if (!oldFloorFlags(text)) continue;
          const legacyOnly =
            legacyOnlyValues.has(value) ||
            (openQuotes.has(separator) && legacyOnlyWhenUnclosed.has(value));
          cases.push({ text, expected: !legacyOnly });
        }
      }
    }
    const path = joinPath(dir, 'assignments.json');
    await writeFile(path, JSON.stringify(cases));
    const recorded: typeof cases = JSON.parse(await readFile(path, 'utf8'));
    const mismatches = recorded.filter(({ text, expected }) => screenFlags(text) !== expected);
    expect(mismatches).toEqual([]);
  });
});
