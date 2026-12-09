import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';

export async function filesWithMarker(dir: string, marker: string): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      found.push(...(await filesWithMarker(path, marker)));
    } else if (entry.isFile() && (await readFile(path)).includes(marker)) {
      found.push(path);
    }
    if (entry.name.includes(marker)) found.push(path);
  }
  return found;
}
