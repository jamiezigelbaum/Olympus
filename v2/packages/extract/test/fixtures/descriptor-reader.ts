import { type BigIntStats, constants, fstatSync, readdirSync } from 'node:fs';
import { runReaderChildIfMain } from '../../src/index.ts';

export interface Descriptor {
  fd: number;
  kind: number;
  dev: string;
  ino: string;
}

export function describeDescriptor(fd: number, info: BigIntStats): Descriptor {
  return {
    fd,
    kind: Number(info.mode) & constants.S_IFMT,
    dev: String(info.dev),
    ino: String(info.ino),
  };
}

runReaderChildIfMain(import.meta.url, async () => {
  // macOS denies /dev/fd access inside the sandbox, so probe the low descriptor range directly.
  const descriptorCeiling = 1024; // number-ok: probe every descriptor from 0 through 1023
  const candidates =
    process.platform === 'linux'
      ? readdirSync('/proc/self/fd')
          .map(Number)
          .sort((a, b) => a - b)
      : Array.from({ length: descriptorCeiling }, (_, fd) => fd);
  const descriptors: Descriptor[] = [];
  for (const fd of candidates) {
    try {
      descriptors.push(describeDescriptor(fd, fstatSync(fd, { bigint: true })));
    } catch (error) {
      // On Linux the directory listing can include the descriptor readdirSync just closed.
      if ((error as NodeJS.ErrnoException).code !== 'EBADF') throw error;
    }
  }
  return { status: 'ready', partial: false, text: JSON.stringify(descriptors) };
});
