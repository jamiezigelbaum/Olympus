/**
 * Sole file in proving-ground/archive holding Olympus v1 legacy level names,
 * trust codes, domain names, and v1 source identifiers (exempted from Rule 6).
 */
export const V1_TIERS = {
  public: 'public',
  low: 'private',
  mid: 'secure',
  secret: 'secrets',
} as const;
export type V1Tier = (typeof V1_TIERS)[keyof typeof V1_TIERS];
export const V1_ALL_TIERS: readonly V1Tier[] = [
  V1_TIERS.public,
  V1_TIERS.low,
  V1_TIERS.mid,
  V1_TIERS.secret,
];
export const V1_WINDOW_TIERS: readonly V1Tier[] = [V1_TIERS.low, V1_TIERS.mid, V1_TIERS.secret];
export const V1_DOMAINS = {
  publicSafe: 'public_safe',
  internal: 'internal',
  secureLocal: 'secure_local',
} as const;
export type V1Domain = (typeof V1_DOMAINS)[keyof typeof V1_DOMAINS];
export const V1_ALL_DOMAINS: readonly V1Domain[] = [
  V1_DOMAINS.publicSafe,
  V1_DOMAINS.internal,
  V1_DOMAINS.secureLocal,
];
export const V1_TRUST: Record<V1Domain, string> = {
  [V1_DOMAINS.publicSafe]: 'S0',
  [V1_DOMAINS.internal]: 'S3',
  [V1_DOMAINS.secureLocal]: 'S4',
};
export const V1_SNIFFER_TIERS = { low: 'personal', high: 'private' } as const;
export const V1_WA_SOURCE = 'whatsapp.personal.messages';
export const sqlIn = (vals: readonly string[]): string => vals.map((v) => `'${v}'`).join(',');
