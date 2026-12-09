export function makeQuickTimeExternalRef(targetPath: string, sampleCount: number): Buffer {
  const box = (type: string, payload: Buffer): Buffer => {
    const hdr = Buffer.alloc(8);
    hdr.writeUInt32BE(8 + payload.length, 0);
    hdr.write(type, 4, 'ascii');
    return Buffer.concat([hdr, payload]);
  };
  const fullBox = (type: string, ver: number, flags: number, payload: Buffer): Buffer => {
    const vf = Buffer.alloc(4);
    vf.writeUInt32BE(((ver & 0xff) << 24) | (flags & 0xffffff), 0);
    return box(type, Buffer.concat([vf, payload]));
  };
  const u32 = (n: number): Buffer => {
    const b = Buffer.alloc(4);
    b.writeUInt32BE(n >>> 0, 0);
    return b;
  };
  // External url data reference (flags = 0 -> outside file reference).
  const urlBox = fullBox('url ', 0, 0, Buffer.from(`${targetPath}\0`, 'utf8'));
  const dref = fullBox('dref', 0, 0, Buffer.concat([u32(1), urlBox]));
  const dinf = box('dinf', dref);
  const sowt = Buffer.alloc(28);
  sowt.writeUInt16BE(1, 6);
  sowt.writeUInt16BE(1, 16);
  sowt.writeUInt16BE(16, 18);
  sowt.writeUInt32BE(16000 << 16, 24);
  const stsd = fullBox('stsd', 0, 0, Buffer.concat([u32(1), box('sowt', sowt)]));
  const stts = fullBox('stts', 0, 0, Buffer.concat([u32(1), u32(sampleCount), u32(1)]));
  const stsc = fullBox('stsc', 0, 0, Buffer.concat([u32(1), u32(1), u32(sampleCount), u32(1)]));
  const stsz = fullBox('stsz', 0, 0, Buffer.concat([u32(2), u32(sampleCount)]));
  // Point past the end of the ~500-byte stub container into the outside canary WAV's audio payload.
  const stco = fullBox('stco', 0, 0, Buffer.concat([u32(1), u32(2048)]));
  const stbl = box('stbl', Buffer.concat([stsd, stts, stsc, stsz, stco]));
  const minf = box('minf', Buffer.concat([fullBox('smhd', 0, 0, Buffer.alloc(4)), dinf, stbl]));
  const mdhd = Buffer.alloc(20);
  mdhd.writeUInt32BE(16000, 8);
  mdhd.writeUInt32BE(sampleCount, 12);
  const hdlr = fullBox(
    'hdlr',
    0,
    0,
    Buffer.concat([Buffer.alloc(4), Buffer.from('soun'), Buffer.alloc(13)]),
  );
  const mdia = box('mdia', Buffer.concat([fullBox('mdhd', 0, 0, mdhd), hdlr, minf]));
  const tkhd = Buffer.alloc(80);
  tkhd.writeUInt32BE(1, 8);
  tkhd.writeUInt32BE(sampleCount, 16);
  const trak = box('trak', Buffer.concat([fullBox('tkhd', 0, 3, tkhd), mdia]));
  const mvhd = Buffer.alloc(96);
  mvhd.writeUInt32BE(16000, 8);
  mvhd.writeUInt32BE(sampleCount, 12);
  mvhd.writeUInt32BE(2, 92);
  const moov = box('moov', Buffer.concat([fullBox('mvhd', 0, 0, mvhd), trak]));
  const ftyp = box('ftyp', Buffer.from('qt  \0\0\0\0qt  ', 'latin1'));
  return Buffer.concat([ftyp, moov]);
}

export const referenceFixtures = [
  {
    name: 'playlist',
    filename: 'playlist.m3u8',
    bytes: (target: string) =>
      Buffer.from(
        `#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:10\n#EXTINF:1.0,\nfile://${target}\n#EXT-X-ENDLIST\n`,
      ),
  },
  {
    name: 'concat',
    filename: 'concat.txt',
    bytes: (target: string) => Buffer.from(`ffconcat version 1.0\nfile '${target}'\n`),
  },
  {
    name: 'QuickTime external reference',
    filename: 'external-ref.m4a',
    bytes: (target: string) => makeQuickTimeExternalRef(target, 8000), // number-ok: fixture samples
  },
] as const;

export const readerFixtures = [
  { name: 'text', supportedMimeTypes: ['text/plain'] },
  { name: 'document', supportedMimeTypes: ['application/pdf'] },
  { name: 'probe', supportedMimeTypes: ['application/json'] },
];
export const fallbackExtensions = [
  'wav',
  'wave',
  'ogg',
  'oga',
  'opus',
  'mp3',
  'm4a',
  'aac',
  'webm',
  'flac',
  'amr',
  'png',
  'jpg',
  'jpeg',
  'webp',
  'gif',
  'bmp',
  'tif',
  'tiff',
];
