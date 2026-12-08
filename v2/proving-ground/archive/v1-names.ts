/**
 * Sole file in proving-ground/archive holding Olympus v1 legacy level names,
 * trust codes, and v1 source identifiers (exempted from the v2 old-name ban).
 */
export type V1Domain = 'public_safe' | 'internal' | 'secure_local';
export type V1Tier = 'public' | 'private' | 'secure' | 'secrets';

export const V1_TRUST: Record<V1Domain, string> = { public_safe: 'S0', internal: 'S3', secure_local: 'S4' };
export const V1_SNIFFER_TIERS = { low: 'personal', high: 'private' } as const;
export const V1_WA_SOURCE = 'whatsapp.personal.messages';
