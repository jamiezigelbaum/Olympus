// Pure deterministic stable ID hash and safe JSON parser for archive items (zero node:* imports per Rule 2).

export class ArchiveParseError extends Error {
  readonly format: string;
  constructor(format: string, message: string) {
    super(`Invalid ${format} archive: ${message}`);
    this.name = 'ArchiveParseError';
    this.format = format;
  }
}

export function safeParseArchiveJson(raw: string, format: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch (err) {
    throw new ArchiveParseError(format, err instanceof Error ? err.message : 'malformed JSON');
  }
}

export function hashId(prefix: string, seed: string): string {
  let h1 = 0x811c9dc5; // number-ok: FNV-1a 32-bit offset basis
  let h2 = 0x01000193; // number-ok: secondary seed for 64-bit collision resistance
  for (let i = 0; i < seed.length; i += 1) {
    const ch = seed.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (ch + i), 0x85ebca6b) >>> 0;
  }
  return `${prefix}:${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}
