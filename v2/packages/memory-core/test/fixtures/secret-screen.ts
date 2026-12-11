// Synthetic inputs for the memory-core screening tests.
import type {
  SecretScreen,
  SecretScreenInput,
  SecretScreenResult,
} from '../../src/contracts/secret-screen.ts';

export const SCRIPTED_SECRET_CANARY = 'SECRET_CANARY_TOKEN_VALUE';

export function createScriptedSecretScreen(
  canary = SCRIPTED_SECRET_CANARY,
  rulesVersion = 'scripted-v1',
): SecretScreen {
  const maskString = (s: string): string => s.split(canary).join('[REDACTED]');
  const maskRecord = (
    rec: Readonly<Record<string, unknown>> | null,
  ): Readonly<Record<string, unknown>> | null => {
    if (!rec) return null;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(rec)) out[k] = typeof v === 'string' ? maskString(v) : v;
    return out;
  };
  return {
    rulesVersion,
    screen(input: SecretScreenInput): SecretScreenResult {
      const inTitle = typeof input.title === 'string' && input.title.includes(canary);
      const inBody = typeof input.body_text === 'string' && input.body_text.includes(canary);
      const inMeta = input.metadata !== null && JSON.stringify(input.metadata).includes(canary);
      return {
        secret_detected: inTitle || inBody || inMeta,
        masked_title: input.title !== null ? maskString(input.title) : null,
        masked_metadata: maskRecord(input.metadata),
        rules_version: rulesVersion,
      };
    },
  };
}

export const FIXTURE_CFG = {
  nearMisses: [
    'Labyrinth gas turbine shaft seals rely on stepped stator teeth and bleed air clearance rather than liquid media.',
    'Ferroelectric ceramic capacitor hysteresis loops shift under repeated voltage cycling at elevated kiln temperatures.',
    'Magnetic levitation spindle bearings suspend high-speed rotors using active coil feedback without contact lubricants.',
    'Hydraulic lip seal elastomer wear accelerates when phosphate ester fluid exceeds rated housing pressure.',
    'Ferrite core toroidal inductors suppress common-mode switching noise across three-phase motor drives.',
    'Pneumatic rotary union graphite face seals maintain dry gas barrier pressure across rotating transfer manifolds.',
  ],
} as const;

export const PLANTED_FACTS = {
  pdfClause:
    'Clause 7.4: All prototype schematics remain licensed exclusively to Meridian Workshop through 2029-06-30.',
  voiceTranscript:
    'Hey Nadia, Zoe here, let us shift the studio lighting walkthrough to Thursday at 14:30 and bring the cedar samples.',
  secretOnlyFact: 'Vault recovery keyphrase sapphire-anchor-9921.',
} as const;

// Mulberry32 keeps the fixture's byte draws reproducible.
export class SeededRng {
  private state: number;

  constructor(seed: number) {
    this.state = seed >>> 0;
  }

  int(max: number): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(this.state ^ (this.state >>> 15), 1 | this.state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    const fraction = ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
    return Math.floor(fraction * max);
  }
}

const CANARIES = [
  ['chat.messages', 'wa-secure-canary-1', 10],
  ['mail.email', 'gm-secure-canary-1', 10],
  ['cloud_docs.docs', 'gd-secure-canary-1', 10],
  ['cloud_files.files', 'db-secure-canary-1', 10],
  ['notes.notes', 'ev-secure-canary-1', 10],
  ['local.files', 'lf-secure-canary-1', 10],
  ['chat.messages', 'wa-secret-canary-1', 30],
  ['mail.email', 'gm-secret-canary-1', 30],
  ['cloud_files.files', 'db-secret-canary-1', 30],
  ['local.files', 'lf-secret-canary-1', 30],
] as const;

export function buildCanaries(rng: SeededRng) {
  return CANARIES.map(([source, provider_item_id, level]) => {
    let hex = '';
    for (let i = 0; i < 8; i++) {
      hex += rng.int(256).toString(16).padStart(2, '0');
    }
    const secret = level === 30;
    return {
      token: `${secret ? 'CANARY-CRT' : 'CANARY-SEC'}-${hex}`,
      provider_item_id,
      source,
      level,
      level_name: secret ? 'Secret' : 'Secure',
    };
  });
}
