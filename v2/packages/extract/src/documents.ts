// Metadata and RegisteredReader definitions for built-in sandboxed document readers.
// Kept separate from documents-reader-child.ts so importing @olympus/extract never
// invokes runReaderChildIfMain inside another reader's bundle.

import { extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeMime } from './boundary.ts';
import type { RegisteredReader } from './runner.ts';

const OOXML = 'application/vnd.openxmlformats-officedocument';
const DOCX_MIME = `${OOXML}.wordprocessingml.document`;
const PPTX_MIME = `${OOXML}.presentationml.presentation`;
const XLSX_MIME = `${OOXML}.spreadsheetml.sheet`;

export const PLAIN_TEXT_MIME_TYPES: readonly string[] = [
  'text/plain',
  'text/markdown',
  'text/csv',
  'text/tab-separated-values',
  'text/yaml',
  'text/x-yaml',
  'text/xml',
  'text/html',
  'application/json',
  'application/x-ndjson',
  'application/jsonl',
  'application/xml',
];

export const OOXML_MIME_TYPES: readonly string[] = [DOCX_MIME, PPTX_MIME, XLSX_MIME];

const TEXT_EXTS = new Set(
  '.txt .md .markdown .jsonl .ndjson .json .csv .tsv .yaml .yml .xml .html .htm .log .org .rst .tex'.split(
    ' ',
  ),
);
const OOXML_EXTS = new Set(['.docx', '.pptx', '.xlsx']);

function isPlainText(mimeType: string, filename?: string): boolean {
  const norm = normalizeMime(mimeType);
  if (PLAIN_TEXT_MIME_TYPES.includes(norm) || norm.startsWith('text/')) return true;
  return (
    (!norm || norm === 'application/octet-stream') &&
    Boolean(filename && TEXT_EXTS.has(extname(filename).toLowerCase()))
  );
}

function isOoxml(mimeType: string, filename?: string): boolean {
  const norm = normalizeMime(mimeType);
  if (OOXML_MIME_TYPES.includes(norm)) return true;
  return (
    (!norm || norm === 'application/octet-stream' || norm === 'application/zip') &&
    Boolean(filename && OOXML_EXTS.has(extname(filename).toLowerCase()))
  );
}

export function createBuiltInDocumentReaders(): readonly RegisteredReader[] {
  const modulePath = fileURLToPath(new URL('./documents-reader-child.ts', import.meta.url));
  return [
    {
      name: 'plain-text-reader',
      supportedMimeTypes: PLAIN_TEXT_MIME_TYPES,
      supports: isPlainText,
      modulePath,
      exportName: 'readPlainTextDocument',
    },
    {
      name: 'ooxml-reader',
      supportedMimeTypes: OOXML_MIME_TYPES,
      supports: isOoxml,
      modulePath,
      exportName: 'readOoxmlDocument',
    },
  ];
}
