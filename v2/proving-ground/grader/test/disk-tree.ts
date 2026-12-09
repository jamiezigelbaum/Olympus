import { lstat, readFile, readdir, readlink } from 'node:fs/promises';
import { join } from 'node:path';

export async function diskTree(path: string): Promise<unknown> {
  const stat = await lstat(path, { bigint: true });
  const identity = [stat.ino, stat.mode, stat.mtimeNs, stat.ctimeNs];
  if (stat.isSymbolicLink()) return [...identity, await readlink(path)];
  if (stat.isDirectory()) {
    const names = (await readdir(path)).sort();
    return [
      ...identity,
      await Promise.all(names.map(async (name) => [name, await diskTree(join(path, name))])),
    ];
  }
  return [...identity, await readFile(path)];
}
