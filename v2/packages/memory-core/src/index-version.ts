// The index version's one maker (L0 Amendment 47 part 1; m1-embed-seam.md rule 2).
// The queue's chunker, the engine's entry and the migrator's writer take the version from here and
// nowhere else.

/**
 * The version of how an item is cut into pieces.
 * A change to how pieces are cut changes this constant in the same commit, and then every piece is
 * owed again (L0 Amendment 25).
 */
export const CHUNKER_VERSION = 'chunker-1';

/**
 * The index version for an embedding space: the chunker's version and the space id the models
 * package makes for the embed entry in force. Refuses an empty space id.
 */
export function makeIndexVersion(spaceId: string): string {
  if (spaceId.trim() === '') {
    throw new RangeError('makeIndexVersion needs the embed entry space id');
  }
  return `${CHUNKER_VERSION}:${spaceId}`;
}
