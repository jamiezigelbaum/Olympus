// Sandboxed child entrypoint for built-in plain-text and OOXML document readers.
// Bundled on demand by createExtractRunner and executed inside the Wall 1 sandbox.

import { readFile } from 'node:fs/promises';
import { inflateRawSync } from 'node:zlib';
import type { ExtractRequest, ExtractResult } from '@olympus/memory-core';
import { runReaderChildIfMain, type ReaderContext } from './runner.ts';

const ZIP_EOCD_SIG = 0x06054b50; // number-ok: ZIP End of Central Directory signature
const ZIP64_EOCD_LOCATOR_SIG = 0x07064b50; // number-ok: ZIP64 End of Central Directory Locator signature
const ZIP64_EOCD_SIG = 0x06064b50; // number-ok: ZIP64 End of Central Directory Record signature
const ZIP_CD_SIG = 0x02014b50; // number-ok: ZIP Central Directory File Header signature
const ZIP_LFH_SIG = 0x04034b50; // number-ok: ZIP Local File Header signature
const ZIP64_EXTRA_ID = 0x0001; // number-ok: ZIP64 Extended Information Extra Field header ID
const ZIP_U16_MAX = 0xffff; // number-ok: 16-bit ZIP64 overflow sentinel
const ZIP_U32_MAX = 0xffffffff; // number-ok: 32-bit ZIP64 overflow sentinel
const OLE2_SIG = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]); // number-ok: OLE2 Compound Binary magic
const MAX_ZIP_ENTRIES = 4_096;
const MAX_XML_ENTRY_BYTES = 16 * 1024 * 1024;

const MAX_UNICODE_CODEPOINT = 0x10ffff; // number-ok: maximum valid Unicode scalar value

function safeFromCodePoint(code: number): string {
  if (!Number.isInteger(code) || code < 0 || code > MAX_UNICODE_CODEPOINT) return '';
  return String.fromCodePoint(code);
}

function decodeXmlEntities(raw: string): string {
  return raw
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, d: string) => safeFromCodePoint(Number(d)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h: string) => safeFromCodePoint(parseInt(h, 16)));
}

function xmlToText(xml: string): string {
  return decodeXmlEntities(
    xml
      .replace(/<\/(?:w:p|a:p|p|w:tr|tr|row|si|br|w:br|a:br)[^>]*>/gi, '\n')
      .replace(/<\/(?:w:tc|tc|c)[^>]*>/gi, '\t')
      .replace(/<[^>]+>/g, ''),
  )
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

interface ZipEntry {
  readonly name: string;
  readonly method: number;
  readonly compSize: number;
  readonly uncompSize: number;
  readonly localOffset: number;
}

function readZip64Extra(
  buf: Buffer,
  extraStart: number,
  extraEnd: number,
  uncompSize: number,
  compSize: number,
  localOffset: number,
): { uncompSize: number; compSize: number; localOffset: number } | null {
  let pos = extraStart;
  while (pos + 4 <= extraEnd) {
    const headerId = buf.readUInt16LE(pos);
    const dataSize = buf.readUInt16LE(pos + 2);
    const dataStart = pos + 4;
    const dataEnd = dataStart + dataSize;
    if (dataEnd > extraEnd) break;
    if (headerId === ZIP64_EXTRA_ID) {
      let cur = dataStart;
      let nextUncomp = uncompSize;
      let nextComp = compSize;
      let nextOffset = localOffset;
      if (nextUncomp === ZIP_U32_MAX) {
        if (cur + 8 > dataEnd) return null;
        nextUncomp = Number(buf.readBigUInt64LE(cur));
        cur += 8;
      }
      if (nextComp === ZIP_U32_MAX) {
        if (cur + 8 > dataEnd) return null;
        nextComp = Number(buf.readBigUInt64LE(cur));
        cur += 8;
      }
      if (nextOffset === ZIP_U32_MAX) {
        if (cur + 8 > dataEnd) return null;
        nextOffset = Number(buf.readBigUInt64LE(cur));
        cur += 8;
      }
      if (
        !Number.isSafeInteger(nextUncomp) ||
        !Number.isSafeInteger(nextComp) ||
        !Number.isSafeInteger(nextOffset)
      ) {
        return null;
      }
      return { uncompSize: nextUncomp, compSize: nextComp, localOffset: nextOffset };
    }
    pos = dataEnd;
  }
  return null;
}

function readZipDirectory(buf: Buffer): ZipEntry[] | null {
  const minEocd = 22;
  if (buf.length < minEocd) return null;
  const searchStart = Math.max(0, buf.length - 65_557);
  let eocdPos = -1;
  for (let i = buf.length - minEocd; i >= searchStart; i -= 1) {
    if (buf.readUInt32LE(i) === ZIP_EOCD_SIG) {
      eocdPos = i;
      break;
    }
  }
  if (eocdPos < 0) return null;
  let entryCount = buf.readUInt16LE(eocdPos + 10);
  let cdOffset = buf.readUInt32LE(eocdPos + 16);
  if (entryCount === ZIP_U16_MAX || cdOffset === ZIP_U32_MAX) {
    const locPos = eocdPos - 20;
    if (locPos < 0 || buf.readUInt32LE(locPos) !== ZIP64_EOCD_LOCATOR_SIG) return null;
    const z64Offset = Number(buf.readBigUInt64LE(locPos + 8));
    if (
      !Number.isSafeInteger(z64Offset) ||
      z64Offset < 0 ||
      z64Offset + 56 > buf.length ||
      buf.readUInt32LE(z64Offset) !== ZIP64_EOCD_SIG
    ) {
      return null;
    }
    if (entryCount === ZIP_U16_MAX) entryCount = Number(buf.readBigUInt64LE(z64Offset + 32));
    if (cdOffset === ZIP_U32_MAX) cdOffset = Number(buf.readBigUInt64LE(z64Offset + 48));
    if (!Number.isSafeInteger(entryCount) || !Number.isSafeInteger(cdOffset)) return null;
  }
  if (entryCount > MAX_ZIP_ENTRIES || cdOffset < 0 || cdOffset >= buf.length) return null;

  const entries: ZipEntry[] = [];
  let pos = cdOffset;
  for (let i = 0; i < entryCount && pos + 46 <= buf.length; i += 1) {
    if (buf.readUInt32LE(pos) !== ZIP_CD_SIG) return null;
    const method = buf.readUInt16LE(pos + 10);
    let compSize = buf.readUInt32LE(pos + 20);
    let uncompSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    let localOffset = buf.readUInt32LE(pos + 42);
    const nameEnd = pos + 46 + nameLen;
    const extraEnd = nameEnd + extraLen;
    if (extraEnd > buf.length) return null;
    if (compSize === ZIP_U32_MAX || uncompSize === ZIP_U32_MAX || localOffset === ZIP_U32_MAX) {
      const z64 = readZip64Extra(buf, nameEnd, extraEnd, uncompSize, compSize, localOffset);
      if (!z64) return null;
      uncompSize = z64.uncompSize;
      compSize = z64.compSize;
      localOffset = z64.localOffset;
    }
    entries.push({
      name: buf.subarray(pos + 46, nameEnd).toString('utf8'),
      method,
      compSize,
      uncompSize,
      localOffset,
    });
    pos = extraEnd + commentLen;
  }
  return entries;
}

function readZipEntryText(buf: Buffer, entry: ZipEntry): string | null {
  if (entry.uncompSize > MAX_XML_ENTRY_BYTES) return null;
  const off = entry.localOffset;
  if (off + 30 > buf.length || buf.readUInt32LE(off) !== ZIP_LFH_SIG) return null;
  const nameLen = buf.readUInt16LE(off + 26);
  const extraLen = buf.readUInt16LE(off + 28);
  const dataStart = off + 30 + nameLen + extraLen;
  const dataEnd = dataStart + entry.compSize;
  if (dataEnd > buf.length) return null;
  const slice = buf.subarray(dataStart, dataEnd);
  if (entry.method === 0) return slice.toString('utf8');
  if (entry.method === 8) {
    try {
      return inflateRawSync(slice, { maxOutputLength: MAX_XML_ENTRY_BYTES }).toString('utf8');
    } catch {
      return null;
    }
  }
  return null;
}

function slideNumber(name: string): number {
  const m = /(\d+)\.xml$/i.exec(name);
  return m ? Number(m[1]) : 0;
}

export async function readPlainTextDocument(
  req: Omit<ExtractRequest, 'signal'>,
  _ctx: ReaderContext,
): Promise<ExtractResult> {
  const raw = await readFile(req.file_path, 'utf8');
  const text = raw.replace(/\0/g, '').trim();
  if (text.length === 0) return { status: 'skipped', reason: 'file_empty' };
  return { status: 'ready', text, partial: false, model_used: null };
}

function parseSharedStringsXml(xml: string): string[] {
  const out: string[] = [];
  for (const siMatch of xml.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/gi)) {
    out.push(xmlToText(siMatch[1] ?? ''));
  }
  return out;
}

function sheetXmlToText(xml: string, sharedStrings: readonly string[]): string {
  const rows: string[] = [];
  for (const rowMatch of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/gi)) {
    const cells: string[] = [];
    for (const cellMatch of rowMatch[1]!.matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>/gi)) {
      const attrs = cellMatch[1] ?? '';
      const inner = cellMatch[2] ?? '';
      const isSharedStr = /\bt\s*=\s*["']s["']/i.test(attrs);
      if (isSharedStr) {
        const valMatch = /<v\b[^>]*>([\s\S]*?)<\/v>/i.exec(inner);
        const idx = valMatch ? Number(valMatch[1]!.trim()) : Number.NaN;
        if (Number.isInteger(idx) && idx >= 0 && idx < sharedStrings.length) {
          const txt = sharedStrings[idx]!;
          if (txt.length > 0) cells.push(txt);
        }
        continue;
      }
      const inlineMatch = /<is\b[^>]*>([\s\S]*?)<\/is>/i.exec(inner);
      if (inlineMatch) {
        const txt = xmlToText(inlineMatch[1]!);
        if (txt.length > 0) cells.push(txt);
        continue;
      }
      const valMatch = /<v\b[^>]*>([\s\S]*?)<\/v>/i.exec(inner);
      if (valMatch) {
        const txt = decodeXmlEntities(valMatch[1]!).trim();
        if (txt.length > 0) cells.push(txt);
      }
    }
    if (cells.length > 0) rows.push(cells.join('\t'));
  }
  return rows.join('\n').trim();
}

export async function readOoxmlDocument(
  req: Omit<ExtractRequest, 'signal'>,
  _ctx: ReaderContext,
): Promise<ExtractResult> {
  const buf = await readFile(req.file_path);
  if (buf.length >= OLE2_SIG.length && buf.subarray(0, OLE2_SIG.length).equals(OLE2_SIG)) {
    // Legacy binary Office (.doc/.xls/.ppt) misnamed as OOXML or password-encrypted OOXML container.
    return { status: 'skipped', reason: 'unsupported_mime' };
  }
  const entries = readZipDirectory(buf);
  if (!entries) return { status: 'failed', error: 'child_failed', retryable: false };

  const sharedEntry = entries.find((e) => e.name.toLowerCase() === 'xl/sharedstrings.xml');
  const sharedStringsXml = sharedEntry ? readZipEntryText(buf, sharedEntry) : null;
  const sharedStrings = sharedStringsXml ? parseSharedStringsXml(sharedStringsXml) : [];
  const hasWorksheets = entries.some((e) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(e.name));

  const targets = entries
    .filter((e) => {
      const n = e.name.toLowerCase();
      return (
        n === 'word/document.xml' ||
        /^word\/(header|footer)\d*\.xml$/.test(n) ||
        /^ppt\/slides\/slide\d+\.xml$/.test(n) ||
        /^ppt\/notesslides\/notesslide\d+\.xml$/.test(n) ||
        (!hasWorksheets && n === 'xl/sharedstrings.xml') ||
        /^xl\/worksheets\/sheet\d+\.xml$/.test(n)
      );
    })
    .sort((a, b) => {
      const sa = slideNumber(a.name);
      const sb = slideNumber(b.name);
      if (sa !== sb) return sa - sb;
      return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
    });

  const parts: string[] = [];
  for (const entry of targets) {
    const xml = readZipEntryText(buf, entry);
    if (!xml) continue;
    const isSheet = /^xl\/worksheets\/sheet\d+\.xml$/i.test(entry.name);
    const text = isSheet ? sheetXmlToText(xml, sharedStrings) : xmlToText(xml);
    if (text.length > 0) parts.push(text);
  }
  const combined = parts.join('\n\n').replace(/\0/g, '').trim();
  if (combined.length === 0) return { status: 'skipped', reason: 'file_empty' };
  return { status: 'ready', text: combined, partial: false, model_used: null };
}

runReaderChildIfMain(import.meta.url, {
  readPlainTextDocument,
  readOoxmlDocument,
});
