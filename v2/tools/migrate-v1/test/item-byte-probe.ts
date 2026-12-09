type Path = readonly string[];

export function payloadLeaves(value: unknown, path: Path = []): Path[] {
  if (typeof value === 'string' || value instanceof Uint8Array) return [path];
  if (!value || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, child]) => payloadLeaves(child, [...path, key]));
}

export let planted: { path: Path; bytes: number } | undefined;

export function plantLeaf(path: Path, bytes: number) {
  planted = { path, bytes };
}

export function enlargePayload<T extends object, U extends object>(item: T, settlement: U): [T, U] {
  if (planted) {
    const { path, bytes } = planted;
    // The test plants one value after policy and normalization have run.
    // Even non-user strings and new nested fields must count once carried.
    const parent = path
      .slice(0, -1)
      .reduce<Record<string, unknown>>((owner, key) => owner[key] as Record<string, unknown>, {
        item,
        settlement,
      });
    const key = path.at(-1)!;
    parent[key] =
      parent[key] instanceof Uint8Array ? new Uint8Array(bytes) : '字'.repeat(Math.ceil(bytes / 3));
  }
  return [item, settlement];
}

export function clearLeaf() {
  planted = undefined;
}

export let bufferedItems = 0;
export function resetBuffered() {
  bufferedItems = 0;
}
export function noteBuffered() {
  bufferedItems++;
}
