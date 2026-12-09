import { type BigIntStats, constants, fstatSync } from 'node:fs';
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

runReaderChildIfMain(import.meta.url, async ({ item_id }) => {
  // The driver sends its highest open fd as the item ID. Include one slot above it.
  const lastFd = Number(item_id) + 1;
  const descriptors: Descriptor[] = [];
  for (let fd = 0; fd <= lastFd; fd++) {
    try {
      descriptors.push(describeDescriptor(fd, fstatSync(fd, { bigint: true })));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EBADF') throw error;
    }
  }
  return { status: 'ready', partial: false, text: JSON.stringify(descriptors) };
});
