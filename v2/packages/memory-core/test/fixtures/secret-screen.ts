// Synthetic inputs for the memory-core screening tests.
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
  ['whatsapp.personal.messages', 'wa-secure-canary-1', 10],
  ['gmail.email', 'gm-secure-canary-1', 10],
  ['google_drive.docs', 'gd-secure-canary-1', 10],
  ['dropbox.files', 'db-secure-canary-1', 10],
  ['evernote.notes', 'ev-secure-canary-1', 10],
  ['local.files', 'lf-secure-canary-1', 10],
  ['whatsapp.personal.messages', 'wa-secret-canary-1', 30],
  ['gmail.email', 'gm-secret-canary-1', 30],
  ['dropbox.files', 'db-secret-canary-1', 30],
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
