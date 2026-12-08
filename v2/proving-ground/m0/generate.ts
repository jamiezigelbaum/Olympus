/**
 * Synthetic Olympus v1 data generator for Milestone 0 proving-ground tests.
 *
 * Generates a small, completely made-up v1 data directory shaped like v1's
 * folder layout (schema v18 stores, tier-ledger, tier-sniffer, secret-locations,
 * media-cache JPEGs, olympus-config/tier-rules.json & privacy.json, and real
 * PDF/DOCX/XLSX/EML/Pages/Keynote fixture files) so every M0 data test runs
 * end-to-end on a laptop with none of Jamie's data.
 */
import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import ExcelJS from 'exceljs';
import { strToU8, zipSync } from 'fflate';
import {
  detectArch,
  detectPlatform,
  writeValidatedResult,
  type SafeError,
} from './lib/result-writer.ts';
import { SeededRng } from './lib/rng.ts';
import type { KnownSourceId } from './lib/v1-discover.ts';
import { encodeFloat32Vector, l2Normalize, nowMs, round } from './lib/stats.ts';

const EMBED_MODEL_ID = 'embeddinggemma-2-litert-24d962e';
const VECTOR_DIM = 768;

const V1_STORE_DDL = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;

CREATE TABLE sync_runs (
  sync_run_id TEXT PRIMARY KEY,
  corpus_id TEXT NOT NULL,
  connector_id TEXT NOT NULL,
  status TEXT NOT NULL,
  cursor TEXT,
  items_seen INTEGER NOT NULL DEFAULT 0,
  items_indexed INTEGER NOT NULL DEFAULT 0,
  started_at TEXT NOT NULL,
  completed_at TEXT,
  error TEXT,
  audit_receipt_sha256 TEXT
);

CREATE TABLE items (
  item_pk INTEGER PRIMARY KEY,
  provider TEXT NOT NULL,
  family TEXT NOT NULL,
  account_scope TEXT NOT NULL,
  provider_item_id TEXT NOT NULL,
  provider_thread_id TEXT,
  provider_conversation_id TEXT,
  normalized_conversation TEXT GENERATED ALWAYS AS (COALESCE(provider_conversation_id, '')) STORED NOT NULL,
  provider_file_id TEXT,
  provider_event_id TEXT,
  local_item_id TEXT NOT NULL,
  source_version TEXT,
  title TEXT,
  search_text TEXT,
  locator_uri TEXT,
  mime_type TEXT NOT NULL,
  authored_at TEXT,
  updated_at TEXT,
  fetched_at TEXT NOT NULL,
  indexed_at TEXT NOT NULL,
  content_hash TEXT,
  trust_tier TEXT NOT NULL,
  tombstoned INTEGER NOT NULL DEFAULT 0,
  deleted_at TEXT,
  sync_run_id TEXT NOT NULL,
  sender_id TEXT,
  sender_label TEXT,
  sender_is_owner INTEGER CHECK(sender_is_owner IS NULL OR sender_is_owner IN (0, 1)),
  reactions_json TEXT,
  source_scope_generation TEXT,
  source_scope_revision TEXT,
  source_scope_folder_keys_json TEXT,
  parent_local_item_id TEXT,
  deferred_locator TEXT,
  bytes_available INTEGER,
  size_bytes INTEGER,
  classification_labels_json TEXT,
  UNIQUE(provider, account_scope, normalized_conversation, provider_item_id),
  FOREIGN KEY(sync_run_id) REFERENCES sync_runs(sync_run_id)
);

CREATE TABLE chunks (
  chunk_pk INTEGER PRIMARY KEY,
  item_pk INTEGER NOT NULL,
  chunk_index INTEGER NOT NULL,
  bounded_text TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  embedding_input_hash TEXT,
  indexed_at TEXT NOT NULL,
  media_path TEXT,
  media_sha256 TEXT,
  UNIQUE(item_pk, chunk_index),
  FOREIGN KEY(item_pk) REFERENCES items(item_pk) ON DELETE CASCADE
);

CREATE TABLE embedding_models (
  model_id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  dimension INTEGER NOT NULL,
  embedding_backend TEXT NOT NULL CHECK(embedding_backend IN ('local', 'cloud')),
  embedding_epoch TEXT NOT NULL,
  cloud_embedding_eligible INTEGER NOT NULL CHECK(cloud_embedding_eligible IN (0, 1)),
  created_at TEXT NOT NULL
);

CREATE TABLE chunk_embeddings (
  chunk_pk INTEGER NOT NULL,
  model_id TEXT NOT NULL,
  item_pk INTEGER NOT NULL,
  content_hash TEXT NOT NULL,
  embedding BLOB NOT NULL,
  embedded_at TEXT NOT NULL,
  PRIMARY KEY (chunk_pk, model_id),
  FOREIGN KEY(chunk_pk) REFERENCES chunks(chunk_pk) ON DELETE CASCADE
);

CREATE TABLE chunk_vector_digest (
  chunk_pk INTEGER PRIMARY KEY,
  model_id TEXT NOT NULL,
  item_pk INTEGER NOT NULL,
  account_scope TEXT,
  digest BLOB NOT NULL,
  FOREIGN KEY(chunk_pk) REFERENCES chunks(chunk_pk) ON DELETE CASCADE
);

CREATE TABLE media_judgments (
  media_sha256 TEXT PRIMARY KEY,
  verdict TEXT NOT NULL CHECK(verdict IN ('sensitive', 'ordinary', 'unjudged')),
  category TEXT,
  margin REAL,
  scores_json TEXT,
  judge_id TEXT NOT NULL,
  reason TEXT,
  judged_at TEXT NOT NULL,
  tier_applied INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  tier_checked_at TEXT
);
`;

const V1_LEDGER_DDL = `
PRAGMA journal_mode = WAL;
CREATE TABLE tier_items (
  provider TEXT NOT NULL,
  account_scope TEXT NOT NULL,
  conversation_key TEXT NOT NULL DEFAULT '',
  provider_item_id TEXT NOT NULL,
  family TEXT NOT NULL,
  metadata_tier TEXT NOT NULL CHECK (metadata_tier IN ('public', 'private', 'secure', 'secrets')),
  content_tier TEXT NOT NULL CHECK (content_tier IN ('public', 'private', 'secure', 'secrets')),
  generation INTEGER NOT NULL DEFAULT 1,
  decided_by TEXT NOT NULL,
  reasons_json TEXT NOT NULL,
  engine_version TEXT NOT NULL,
  map_revision TEXT NOT NULL,
  model_id TEXT,
  previous_metadata_tier TEXT,
  previous_content_tier TEXT,
  state TEXT NOT NULL DEFAULT 'current',
  target_metadata_tier TEXT,
  target_content_tier TEXT,
  stored_trust_domain TEXT,
  stored_trust_tier TEXT,
  content_read INTEGER NOT NULL DEFAULT 1,
  metadata_pending INTEGER NOT NULL DEFAULT 0,
  content_pending INTEGER NOT NULL DEFAULT 0,
  metadata_forced INTEGER NOT NULL DEFAULT 0,
  metadata_flagged INTEGER NOT NULL DEFAULT 0,
  decided_at TEXT NOT NULL,
  routed INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (provider, account_scope, conversation_key, provider_item_id)
);

CREATE TABLE tier_copies (
  provider TEXT NOT NULL,
  account_scope TEXT NOT NULL,
  conversation_key TEXT NOT NULL DEFAULT '',
  provider_item_id TEXT NOT NULL,
  corpus_id TEXT NOT NULL,
  trust_domain TEXT NOT NULL CHECK (trust_domain IN ('public_safe', 'internal', 'secure_local')),
  layers TEXT NOT NULL CHECK (layers IN ('metadata', 'content', 'both')),
  copy_state TEXT NOT NULL CHECK (copy_state IN ('current', 'staged', 'superseded')),
  embed_hold INTEGER NOT NULL DEFAULT 0,
  generation INTEGER NOT NULL DEFAULT 1,
  superseded_by_generation INTEGER,
  previous_layers TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (provider, account_scope, conversation_key, provider_item_id, corpus_id)
);

CREATE TABLE tier_overrides (
  provider TEXT NOT NULL,
  account_scope TEXT NOT NULL,
  conversation_key TEXT NOT NULL DEFAULT '',
  provider_item_id TEXT NOT NULL,
  override_json TEXT NOT NULL,
  set_at TEXT NOT NULL,
  PRIMARY KEY (provider, account_scope, conversation_key, provider_item_id)
);

CREATE TABLE tier_write_intents (
  provider TEXT NOT NULL,
  account_scope TEXT NOT NULL,
  conversation_key TEXT NOT NULL DEFAULT '',
  provider_item_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('content','names','advance','deletion','secret')),
  created_at TEXT NOT NULL,
  PRIMARY KEY (provider, account_scope, conversation_key, provider_item_id)
);
`;

const V1_SNIFFER_DDL = `
PRAGMA journal_mode = WAL;
CREATE TABLE sniffer_verdicts (
  material_hash TEXT NOT NULL,
  model_id TEXT NOT NULL,
  prompt_version TEXT NOT NULL,
  map_revision TEXT NOT NULL,
  tier TEXT NOT NULL CHECK (tier IN ('personal', 'private')),
  category TEXT NOT NULL,
  confidence REAL NOT NULL,
  fail_safe INTEGER NOT NULL DEFAULT 0,
  decided_at TEXT NOT NULL,
  content_hash TEXT,
  model_subject TEXT,
  PRIMARY KEY (material_hash, model_id, prompt_version, map_revision)
);

CREATE TABLE chunk_window_verdicts (
  subject_key TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  model_id TEXT NOT NULL,
  prompt_version TEXT NOT NULL,
  material_hash TEXT NOT NULL,
  window_index INTEGER NOT NULL,
  tier TEXT NOT NULL CHECK (tier IN ('private', 'secure', 'secrets')),
  PRIMARY KEY (subject_key, content_hash, model_id, prompt_version, material_hash, window_index)
);
`;

const V1_SECRETS_DDL = `
PRAGMA journal_mode = WAL;
CREATE TABLE secret_locations (
  provider TEXT NOT NULL,
  account_scope TEXT NOT NULL,
  conversation_key TEXT NOT NULL DEFAULT '',
  provider_item_id TEXT NOT NULL,
  locator TEXT,
  title TEXT,
  names_releasable INTEGER NOT NULL DEFAULT 0,
  folder_keys_json TEXT NOT NULL DEFAULT '[]',
  scope_generation TEXT,
  scope_revision TEXT,
  finding_kinds_json TEXT NOT NULL,
  content_hash TEXT,
  detected_at TEXT NOT NULL,
  PRIMARY KEY (provider, account_scope, conversation_key, provider_item_id)
);
`;

function sha256Hex(input: string | Uint8Array): string {
  return createHash('sha256').update(input).digest('hex');
}

function subjectKey(provider: string, accountScope: string, conv: string, itemId: string): string {
  return sha256Hex(JSON.stringify([provider, accountScope, conv, itemId]));
}

function buildV1EmbeddingText(row: {
  title: string | null;
  searchText: string | null;
  mimeType: string;
  updatedAt: string | null;
  authoredAt: string | null;
  boundedText: string;
}): string {
  const parts: string[] = [];
  if (row.title) parts.push(`Title: ${row.title}`);
  if (row.searchText) parts.push(`Context: ${row.searchText}`);
  if (row.mimeType) parts.push(`MIME type: ${row.mimeType}`);
  const mod = row.updatedAt ?? row.authoredAt;
  if (mod) parts.push(`Modified: ${mod}`);
  if (row.boundedText) parts.push(row.boundedText);
  return parts.join('\n');
}

function formatV1DocumentPrompt(title: string | null, embeddingText: string): string {
  const cleanTitle = title?.replace(/\s+/g, ' ').trim() || 'none';
  return `title: ${cleanTitle} | text: ${embeddingText}`;
}

function hashToUnitVector(tag: string): Float32Array {
  const seedBytes = createHash('sha256').update(tag, 'utf8').digest();
  let s = seedBytes.readUInt32LE(0);
  const vec = new Float32Array(VECTOR_DIM);
  for (let i = 0; i < VECTOR_DIM; i++) {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    vec[i] = (((t ^ (t >>> 14)) >>> 0) / 4294967296) * 2 - 1;
  }
  return l2Normalize(vec);
}

/** Matches lib/litert-stdio-helper.ts syntheticEmbed() identically. */
function syntheticEmbed(prompt: string, imageBytes?: Uint8Array): Float32Array {
  const h = createHash('sha256');
  h.update(prompt, 'utf8');
  if (imageBytes) {
    h.update('\0image:');
    h.update(imageBytes);
  }
  const itemVec = hashToUnitVector(h.digest('hex'));
  const topicMatch = /\btopic\s+(\d+)\b/i.exec(prompt);
  if (topicMatch) {
    const centroid = hashToUnitVector(`synthetic-topic-centroid-${topicMatch[1]}`);
    for (let i = 0; i < VECTOR_DIM; i++) itemVec[i] = centroid[i]! * 0.8 + itemVec[i]! * 0.2;
    return l2Normalize(itemVec);
  }
  return itemVec;
}

function buildDigestBlob(vec: Float32Array): Uint8Array {
  const dims = Math.min(256, vec.length);
  let normSq = 0;
  for (let i = 0; i < dims; i++) normSq += vec[i]! * vec[i]!;
  const norm = Math.sqrt(normSq) || 1;
  let maxAbs = 0;
  const sub = new Float32Array(dims);
  for (let i = 0; i < dims; i++) {
    const v = vec[i]! / norm;
    sub[i] = v;
    const a = Math.abs(v);
    if (a > maxAbs) maxAbs = a;
  }
  const scale = maxAbs > 0 ? maxAbs / 127 : 1;
  const buf = new Uint8Array(4 + dims);
  new DataView(buf.buffer).setFloat32(0, scale, true);
  for (let i = 0; i < dims; i++) {
    const q = maxAbs > 0 ? Math.max(-127, Math.min(127, Math.round((sub[i]! / maxAbs) * 127))) : 0;
    buf[4 + i] = q & 0xff;
  }
  return buf;
}

/**
 * A small real JPEG (v1's own known-good LiteRT probe picture, litert-isolation.ts)
 * with a distinct COM (comment) marker per photo index, so each photo decodes in
 * LiteRT's vision encoder and has a distinct SHA-256. (A 1x1 grey JPEG is refused.)
 */
function makeValidJpeg(tag: string): Uint8Array {
  const base = Buffer.from('/9j/4AAQSkZJRgABAQAASABIAAD/4QBMRXhpZgAATU0AKgAAAAgAAYdpAAQAAAABAAAAGgAAAAAAA6ABAAMAAAABAAEAAKACAAQAAAABAAAAIKADAAQAAAABAAAAIAAAAAD/7QA4UGhvdG9zaG9wIDMuMAA4QklNBAQAAAAAAAA4QklNBCUAAAAAABDUHYzZjwCyBOmACZjs+EJ+/8AAEQgAIAAgAwEiAAIRAQMRAf/EAB8AAAEFAQEBAQEBAAAAAAAAAAABAgMEBQYHCAkKC//EALUQAAIBAwMCBAMFBQQEAAABfQECAwAEEQUSITFBBhNRYQcicRQygZGhCCNCscEVUtHwJDNicoIJChYXGBkaJSYnKCkqNDU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6g4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2drh4uPk5ebn6Onq8fLz9PX29/j5+v/EAB8BAAMBAQEBAQEBAQEAAAAAAAABAgMEBQYHCAkKC//EALURAAIBAgQEAwQHBQQEAAECdwABAgMRBAUhMQYSQVEHYXETIjKBCBRCkaGxwQkjM1LwFWJy0QoWJDThJfEXGBkaJicoKSo1Njc4OTpDREVGR0hJSlNUVVZXWFlaY2RlZmdoaWpzdHV2d3h5eoKDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uLj5OXm5+jp6vLz9PX29/j5+v/bAEMACQkJCQkJEAkJEBYQEBAWHhYWFhYeJh4eHh4eJi4mJiYmJiYuLi4uLi4uLjc3Nzc3N0BAQEBASEhISEhISEhISP/bAEMBCwwMEhESHxERH0szKjNLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS//dAAQAAv/aAAwDAQACEQMRAD8A8witvatGK29q0Yrb2rRitvavZqYgzweKM6K29q0Yrb2rRitvatGK29q8+piD6/B4o//QpxW3tWjFbe1aEVt7VoxW3tWNTEHymDxRnxW3tWjFbe1aEVt7VoxWvtXn1MQfX4PFH//Z', 'base64');
  const comment = Buffer.from(tag, 'utf8');
  const comHeader = Buffer.alloc(4);
  comHeader[0] = 0xff;
  comHeader[1] = 0xfe;
  comHeader.writeUInt16BE(comment.length + 2, 2);
  // Insert COM marker right after SOI (first 2 bytes)
  return Buffer.concat([base.subarray(0, 2), comHeader, comment, base.subarray(2)]);
}

/** Build a minimal valid PDF 1.4 containing real extractable text lines. */
function makeTextPdf(lines: string[]): Uint8Array {
  const esc = (s: string) => s.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
  const textOps = lines
    .map((line, i) => `BT /F1 12 Tf 72 ${740 - i * 18} Td (${esc(line)}) Tj ET`)
    .join('\n');
  const stream = Buffer.from(`${textOps}\n`, 'utf8');

  const objs: string[] = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n',
    `4 0 obj\n<< /Length ${stream.length} >>\nstream\n${stream.toString('utf8')}endstream\nendobj\n`,
    '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
  ];

  const header = '%PDF-1.4\n';
  const offsets: number[] = [];
  let body = header;
  for (const obj of objs) {
    offsets.push(Buffer.byteLength(body, 'utf8'));
    body += obj;
  }
  const xrefOffset = Buffer.byteLength(body, 'utf8');
  let xref = `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) {
    xref += `${String(off).padStart(10, '0')} 00000 n \n`;
  }
  const trailer = `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(body + xref + trailer, 'utf8');
}

/** Build a minimal valid image-only PDF (no text layer -> scan_pdf). */
function makeScanPdf(): Uint8Array {
  // 8x8 grayscale bitmap with zero text operators
  const imgData = Buffer.alloc(64, 0xd0);
  const objs: string[] = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /XObject << /Im0 5 0 R >> >> >>\nendobj\n',
    '4 0 obj\n<< /Length 26 >>\nstream\nq 200 0 0 200 100 500 cm /Im0 Do Q\nendstream\nendobj\n',
    `5 0 obj\n<< /Type /XObject /Subtype /Image /Width 8 /Height 8 /ColorSpace /DeviceGray /BitsPerComponent 8 /Length ${imgData.length} >>\nstream\n${imgData.toString('latin1')}\nendstream\nendobj\n`,
  ];
  const header = '%PDF-1.4\n';
  const offsets: number[] = [];
  let body = header;
  for (const obj of objs) {
    offsets.push(Buffer.byteLength(body, 'latin1'));
    body += obj;
  }
  const xrefOffset = Buffer.byteLength(body, 'latin1');
  let xref = `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) xref += `${String(off).padStart(10, '0')} 00000 n \n`;
  const trailer = `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(body + xref + trailer, 'latin1');
}

/** Build a valid minimal DOCX file via fflate. */
function makeDocx(paragraphs: string[]): Uint8Array {
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const pXml = paragraphs.map((p) => `<w:p><w:r><w:t>${esc(p)}</w:t></w:r></w:p>`).join('');
  const docXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
    `<w:body>${pXml}</w:body></w:document>`;
  const contentTypes =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
    '</Types>';
  const rels =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
    '</Relationships>';
  return zipSync({
    '[Content_Types].xml': strToU8(contentTypes),
    '_rels/.rels': strToU8(rels),
    'word/document.xml': strToU8(docXml),
  });
}

async function makeXlsx(rows: Array<Array<string | number>>): Promise<Uint8Array> {
  const wb = new ExcelJS.Workbook();
  const sheet = wb.addWorksheet('Summary');
  for (const row of rows) sheet.addRow(row);
  const buf = await wb.xlsx.writeBuffer();
  return new Uint8Array(buf as ArrayBuffer);
}

function makeEml(subject: string, from: string, body: string): Uint8Array {
  const raw = [
    `From: ${from}`,
    'To: owner@synthetic.example',
    `Subject: ${subject}`,
    'Date: Mon, 07 Dec 2026 10:15:00 +0000',
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset="utf-8"',
    '',
    body,
    '',
  ].join('\r\n');
  return Buffer.from(raw, 'utf8');
}

function makeIworkPackage(variant: 'preview_pdf' | 'index_xml' | 'iwa_only', lines: string[]): Uint8Array {
  const entries: Record<string, Uint8Array> = {};
  if (variant === 'preview_pdf') {
    entries['QuickLook/Preview.pdf'] = makeTextPdf(lines);
    entries['Index/Document.iwa'] = strToU8(`\x00\x01\x0a${lines.join(' ')}`);
  } else if (variant === 'index_xml') {
    const xml = `<?xml version="1.0" encoding="UTF-8"?><document><p>${lines.join('</p><p>')}</p></document>`;
    entries['index.xml'] = strToU8(xml);
  } else {
    // Simulated IWA binary containing readable UTF-8 text fragments
    const payload = lines.map((l) => `\x0a${String.fromCharCode(Math.min(120, l.length))}${l}`).join('\x00\x00');
    entries['Index/Document.iwa'] = strToU8(`\x00\x02\x00${payload}`);
  }
  return zipSync(entries);
}

function makeLongText(rng: SeededRng, topic: string, targetChars: number): string {
  const vocab = [
    'project', 'milestone', 'schedule', 'budget', 'contract', 'review', 'architecture',
    'database', 'migration', 'summary', 'analysis', 'invoice', 'shipment', 'proposal',
    'meeting', 'deliverable', 'quarter', 'forecast', 'garden', 'recipe', 'travel', 'notebook',
  ];
  const parts: string[] = [`Synthetic ${topic} document.`];
  let len = parts[0]!.length;
  let sentence = 1;
  while (len < targetChars) {
    const words: string[] = [];
    for (let i = 0; i < 14; i++) words.push(vocab[rng.int(vocab.length)]!);
    const line = `Section ${sentence}: ${topic} ${words.join(' ')}.`;
    parts.push(line);
    len += line.length + 1;
    sentence++;
  }
  return parts.join(' ');
}

function openInitStore(path: string, seedTs: string): Database {
  const db = new Database(path, { create: true });
  db.exec(V1_STORE_DDL);
  db.query(
    `INSERT INTO sync_runs (sync_run_id, corpus_id, connector_id, status, started_at, completed_at)
     VALUES ('run-1', 'synthetic', 'synthetic', 'completed', ?, ?)`,
  ).run(seedTs, seedTs);
  db.query(
    `INSERT INTO embedding_models (model_id, provider, dimension, embedding_backend, embedding_epoch, cloud_embedding_eligible, created_at)
     VALUES (?, 'built-in', ?, 'local', 'local:built-in:embeddinggemma-2-litert-24d962e:768', 0, ?)`,
  ).run(EMBED_MODEL_ID, VECTOR_DIM, seedTs);
  return db;
}

interface SourceSpec {
  source: KnownSourceId;
  provider: string;
  family: string;
  hasPublic: boolean;
  archivePrefix?: string;
}

const SOURCES: SourceSpec[] = [
  { source: 'telegram.messages', provider: 'telegram', family: 'chat', hasPublic: false },
  { source: 'whatsapp.personal.messages', provider: 'whatsapp', family: 'chat', hasPublic: false },
  { source: 'gmail.email', provider: 'gmail', family: 'email', hasPublic: true },
  { source: 'dropbox.files', provider: 'dropbox', family: 'file', hasPublic: true },
  { source: 'google_drive.docs', provider: 'google_drive', family: 'file', hasPublic: true },
  { source: 'local.files', provider: 'local_files', family: 'file', hasPublic: true },
  { source: 'x.bookmarks', provider: 'x_bookmarks', family: 'bookmark', hasPublic: false },
  { source: 'archive.imports', provider: 'archive', family: 'note', hasPublic: false, archivePrefix: 'note.' },
];

async function main(): Promise<void> {
  const t0 = nowMs();
  const dataDir = process.argv[2];
  const outDir = process.argv[3];
  if (!dataDir || !outDir) {
    console.error('Usage: bun generate.ts <data-dir> <out-dir>');
    process.exit(2);
  }

  const seed = Number(process.env.M0_SEED ?? '20261208');
  const rng = new SeededRng(seed);
  const vectorTarget = Number(process.env.M0_GEN_VECTOR_COUNT ?? '1500');
  const seedTs = '2026-12-08T12:00:00.000Z';
  const errors: SafeError[] = [];

  rmSync(dataDir, { recursive: true, force: true });
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(join(dataDir, 'media-cache'), { recursive: true });
  mkdirSync(join(dataDir, 'olympus-config'), { recursive: true });
  mkdirSync(join(dataDir, 'fixtures-files'), { recursive: true });
  writeFileSync(join(dataDir, '.synthetic-marker'), 'synthetic-m0-v1-fixture\n', 'utf8');

  // Owner tier rules & privacy profile in olympus-config/
  writeFileSync(
    join(dataDir, 'olympus-config', 'tier-rules.json'),
    JSON.stringify(
      {
        schemaVersion: 1,
        rules: [
          {
            id: 'rule-public-notes',
            source: 'dropbox',
            match: { pathPrefix: '/published' },
            tier: 'private',
            strength: 'force',
          },
          {
            id: 'rule-newsletter-sender',
            source: 'gmail',
            match: { sender: '@newsletter.synthetic.example' },
            tier: 'private',
            strength: 'force',
          },
          {
            id: 'privacy-chat-health',
            source: 'telegram',
            match: { chat: 'chat-health' },
            tier: 'secure',
            strength: 'prior',
          },
        ],
      },
      null,
      2,
    ),
    'utf8',
  );
  writeFileSync(
    join(dataDir, 'olympus-config', 'privacy.json'),
    JSON.stringify(
      {
        schemaVersion: 1,
        description: 'Keep medical, legal, and financial details private.',
        rules: [{ kind: 'chat', source_id: 'telegram.messages', key: 'chat-health', display: 'Health Chat' }],
        updatedAt: seedTs,
      },
      null,
      2,
    ),
    'utf8',
  );

  // Create 16 topic centroids for clustered vectors (gives meaningful top-20 recall in Test 2a)
  const centroids: Float32Array[] = [];
  for (let c = 0; c < 16; c++) {
    const v = new Float32Array(VECTOR_DIM);
    for (let i = 0; i < VECTOR_DIM; i++) v[i] = rng.gaussian();
    centroids.push(l2Normalize(v));
  }

  function clusteredVector(clusterIdx: number): Float32Array {
    const base = centroids[clusterIdx % centroids.length]!;
    const v = new Float32Array(VECTOR_DIM);
    for (let i = 0; i < VECTOR_DIM; i++) v[i] = base[i]! + 0.35 * rng.gaussian();
    return l2Normalize(v);
  }

  let totalItems = 0;
  let totalChunks = 0;
  let totalVectors = 0;
  let totalPhotos = 0;
  let totalFixtureFiles = 0;
  const perSourceItems: Partial<Record<KnownSourceId, number>> = {};

  const insertItemWithChunk = (opts: {
    storeDb: Database;
    ledgerDb: Database;
    snifferDb: Database;
    secretsDb: Database;
    spec: SourceSpec;
    trustDomain: 'public_safe' | 'internal' | 'secure_local';
    itemId: string;
    conv: string;
    title: string;
    searchText: string;
    locatorUri: string;
    mimeType: string;
    senderLabel?: string;
    folderKeys?: string[];
    labels?: string[];
    text: string;
    ledgerTier: 'public' | 'private' | 'secure' | 'secrets';
    decidedBy: string;
    reasons: string[];
    contentPending?: number;
    overrideTier?: 'public' | 'private' | 'secure' | 'secrets';
    addAllWindowVerdicts?: boolean;
    addPartialWindowVerdicts?: boolean;
    mediaPath?: string;
    mediaSha256?: string;
    mediaBytes?: Uint8Array;
    useDeterministicTextEmbed?: boolean;
    clusterIdx?: number;
    tombstoned?: number;
  }) => {
    const accountScope = 'acct-1';
    const trustTierMap = { public_safe: 'S0', internal: 'S3', secure_local: 'S4' } as const;
    const itemHash = sha256Hex(opts.text);

    const res = opts.storeDb
      .query(
        `INSERT INTO items (
          provider, family, account_scope, provider_item_id, provider_conversation_id,
          local_item_id, title, search_text, locator_uri, mime_type,
          authored_at, updated_at, fetched_at, indexed_at, content_hash,
          trust_tier, tombstoned, sync_run_id, sender_label,
          source_scope_folder_keys_json, classification_labels_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'run-1', ?, ?, ?)`,
      )
      .run(
        opts.spec.provider,
        opts.spec.family,
        accountScope,
        opts.itemId,
        opts.conv || null,
        `${opts.spec.provider}:${opts.itemId}`,
        opts.title,
        opts.searchText,
        opts.locatorUri,
        opts.mimeType,
        seedTs,
        seedTs,
        seedTs,
        seedTs,
        itemHash,
        trustTierMap[opts.trustDomain],
        opts.tombstoned ?? 0,
        opts.senderLabel ?? null,
        opts.folderKeys ? JSON.stringify(opts.folderKeys) : null,
        opts.labels ? JSON.stringify(opts.labels) : null,
      );
    const itemPk = Number(res.lastInsertRowid);

    // Split text into contiguous <= 4000-char chunks just like v1 local-index.ts
    const trimmed = opts.text.trim();
    const slices: string[] = [];
    if (trimmed.length > 0) {
      for (let off = 0; off < trimmed.length; off += 4000) {
        slices.push(trimmed.slice(off, off + 4000));
      }
    }

    const subj = subjectKey(opts.spec.provider, accountScope, opts.conv, opts.itemId);

    for (let ci = 0; ci < slices.length; ci++) {
      const slice = slices[ci]!;
      const cHash = sha256Hex(slice);
      const embedText = buildV1EmbeddingText({
        title: opts.title,
        searchText: opts.searchText,
        mimeType: opts.mimeType,
        updatedAt: seedTs,
        authoredAt: seedTs,
        boundedText: slice,
      });
      const isPhotoChunk = ci === 0 && Boolean(opts.mediaSha256);
      const embedInputHash = isPhotoChunk
        ? sha256Hex(`${embedText}\n\u0000image:sha256:${opts.mediaSha256}`)
        : sha256Hex(embedText);

      const cRes = opts.storeDb
        .query(
          `INSERT INTO chunks (item_pk, chunk_index, bounded_text, content_hash, embedding_input_hash, indexed_at, media_path, media_sha256)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          itemPk,
          ci,
          slice,
          cHash,
          embedInputHash,
          seedTs,
          isPhotoChunk ? (opts.mediaPath ?? null) : null,
          isPhotoChunk ? (opts.mediaSha256 ?? null) : null,
        );
      const chunkPk = Number(cRes.lastInsertRowid);
      totalChunks++;

      const vec = syntheticEmbed(
        formatV1DocumentPrompt(opts.title, embedText),
        isPhotoChunk ? opts.mediaBytes : undefined,
      );
      opts.storeDb
        .query(
          `INSERT INTO chunk_embeddings (chunk_pk, model_id, item_pk, content_hash, embedding, embedded_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(chunkPk, EMBED_MODEL_ID, itemPk, embedInputHash, encodeFloat32Vector(vec), seedTs);
      opts.storeDb
        .query(
          `INSERT INTO chunk_vector_digest (chunk_pk, model_id, item_pk, account_scope, digest)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(chunkPk, EMBED_MODEL_ID, itemPk, accountScope, buildDigestBlob(vec));
      totalVectors++;

      if (opts.addAllWindowVerdicts || opts.addPartialWindowVerdicts) {
        const winCount = Math.ceil(slice.length / 1200);
        const writeCount = opts.addAllWindowVerdicts ? winCount : Math.max(0, winCount - 1);
        for (let w = 0; w < writeCount; w++) {
          opts.snifferDb
            .query(
              `INSERT OR IGNORE INTO chunk_window_verdicts
               (subject_key, content_hash, model_id, prompt_version, material_hash, window_index, tier)
               VALUES (?, ?, 'synthetic-sniffer', 'v1', ?, ?, 'private')`,
            )
            .run(subj, cHash, `mat-${w}`, w);
        }
      }
    }

    if (opts.tombstoned) return;

    // Ledger rows
    if (opts.ledgerTier === 'secrets') {
      opts.secretsDb
        .query(
          `INSERT OR IGNORE INTO secret_locations
           (provider, account_scope, conversation_key, provider_item_id, locator, title, finding_kinds_json, detected_at)
           VALUES (?, ?, ?, ?, ?, ?, '["api_key"]', ?)`,
        )
        .run(opts.spec.provider, accountScope, opts.conv, opts.itemId, opts.locatorUri, opts.title, seedTs);
    }

    opts.ledgerDb
      .query(
        `INSERT OR REPLACE INTO tier_items (
          provider, account_scope, conversation_key, provider_item_id, family,
          metadata_tier, content_tier, decided_by, reasons_json,
          engine_version, map_revision, stored_trust_domain, stored_trust_tier,
          content_read, content_pending, decided_at, routed
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '2026-10-29.p8', 'none', ?, ?, ?, ?, ?, 1)`,
      )
      .run(
        opts.spec.provider,
        accountScope,
        opts.conv,
        opts.itemId,
        opts.spec.family,
        opts.ledgerTier,
        opts.ledgerTier,
        opts.decidedBy,
        JSON.stringify(opts.reasons),
        opts.trustDomain,
        trustTierMap[opts.trustDomain],
        trimmed.length > 0 ? 1 : 0,
        opts.contentPending ?? 0,
        seedTs,
      );

    opts.ledgerDb
      .query(
        `INSERT OR REPLACE INTO tier_copies (
          provider, account_scope, conversation_key, provider_item_id,
          corpus_id, trust_domain, layers, copy_state, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'both', 'current', ?)`,
      )
      .run(opts.spec.provider, accountScope, opts.conv, opts.itemId, `${opts.spec.source}:${opts.trustDomain}`, opts.trustDomain, seedTs);

    if (opts.overrideTier) {
      opts.ledgerDb
        .query(
          `INSERT OR REPLACE INTO tier_overrides
           (provider, account_scope, conversation_key, provider_item_id, override_json, set_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          opts.spec.provider,
          accountScope,
          opts.conv,
          opts.itemId,
          JSON.stringify({ kind: 'tier', tier: opts.overrideTier }),
          seedTs,
        );
    }

    totalItems++;
    perSourceItems[opts.spec.source] = (perSourceItems[opts.spec.source] ?? 0) + 1;
  };

  // Pre-build 5 real JPEGs for Test 1a photo embeddings
  const photos: Array<{ path: string; sha256: string; bytes: Uint8Array; ocr: string }> = [];
  for (let p = 0; p < 5; p++) {
    const bytes = makeValidJpeg(`synthetic-photo-${p}-seed-${seed}`);
    const hash = sha256Hex(bytes);
    const mediaPath = join(dataDir, 'media-cache', `${hash}.jpg`);
    writeFileSync(mediaPath, bytes);
    photos.push({
      path: mediaPath,
      sha256: hash,
      bytes,
      ocr: p % 2 === 0 ? `Photo\nReceipt total 42.00 ref ${p}` : 'Photo',
    });
    totalPhotos++;
  }

  // Pre-build fixture document files for Test 8 (across all 7 formats + multiple Pages/Keynote variants)
  const fixturesDir = join(dataDir, 'fixtures-files');
  interface FixtureDoc {
    format: string;
    filename: string;
    mimeType: string;
    storedText: string;
    bytes: Uint8Array;
  }
  const fixtureDocs: FixtureDoc[] = [];

  for (let i = 0; i < 4; i++) {
    const lines = [
      `Quarterly Project Plan ${i + 1}`,
      `Prepared for synthetic archive evaluation number ${i + 1}.`,
      'Includes architecture notes, timelines, and resource allocation.',
    ];
    fixtureDocs.push({
      format: 'text_pdf',
      filename: `plan-${i + 1}.pdf`,
      mimeType: 'application/pdf',
      storedText: lines.join('\n'),
      bytes: makeTextPdf(lines),
    });
  }
  for (let i = 0; i < 3; i++) {
    fixtureDocs.push({
      format: 'scan_pdf',
      filename: `scan-${i + 1}.pdf`,
      mimeType: 'application/pdf',
      storedText: `Scanned invoice reference ${i + 1} balance due 120 dollars`,
      bytes: makeScanPdf(),
    });
  }
  for (let i = 0; i < 4; i++) {
    const paras = [
      `Design Specification ${i + 1}`,
      `This document outlines module boundaries and testing conventions for release ${i + 1}.`,
      'Every component communicates through clean typed interfaces.',
    ];
    fixtureDocs.push({
      format: 'docx',
      filename: `spec-${i + 1}.docx`,
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      storedText: paras.join('\n'),
      bytes: makeDocx(paras),
    });
  }
  for (let i = 0; i < 4; i++) {
    const rows: Array<Array<string | number>> = [
      ['Item', 'Category', 'Amount'],
      [`Hosting ${i + 1}`, 'Infrastructure', 120 + i * 10],
      [`Storage ${i + 1}`, 'Backup', 45 + i * 5],
      [`Compute ${i + 1}`, 'Inference', 310 + i * 25],
    ];
    fixtureDocs.push({
      format: 'xlsx',
      filename: `budget-${i + 1}.xlsx`,
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      storedText: rows.map((r) => r.join('\t')).join('\n'),
      bytes: await makeXlsx(rows),
    });
  }
  for (let i = 0; i < 4; i++) {
    const body = `Hello team, please review release note ${i + 1} before Friday afternoon. All automated checks are green.`;
    fixtureDocs.push({
      format: 'eml',
      filename: `note-${i + 1}.eml`,
      mimeType: 'message/rfc822',
      storedText: `Subject: Release Note ${i + 1}\nFrom: alex@synthetic.example\n\n${body}`,
      bytes: makeEml(`Release Note ${i + 1}`, 'alex@synthetic.example', body),
    });
  }
  // Pages & Keynote: mix of QuickLook/Preview.pdf, index.xml, and IWA-only so iWork share is non-trivial
  const iworkVariants: Array<'preview_pdf' | 'index_xml' | 'iwa_only'> = [
    'preview_pdf', 'preview_pdf', 'index_xml', 'iwa_only', 'preview_pdf', 'iwa_only',
  ];
  for (let i = 0; i < iworkVariants.length; i++) {
    const v = iworkVariants[i]!;
    const pLines = [`Apple Pages memo ${i + 1}`, `Variant ${v} synthetic research outline and checklist.`];
    fixtureDocs.push({
      format: 'pages',
      filename: `memo-${i + 1}.pages`,
      mimeType: 'application/vnd.apple.pages',
      storedText: pLines.join('\n'),
      bytes: makeIworkPackage(v, pLines),
    });
    const kLines = [`Apple Keynote deck ${i + 1}`, `Slide notes for variant ${v} architecture briefing.`];
    fixtureDocs.push({
      format: 'keynote',
      filename: `deck-${i + 1}.key`,
      mimeType: 'application/vnd.apple.keynote',
      storedText: kLines.join('\n'),
      bytes: makeIworkPackage(v, kLines),
    });
  }

  for (const doc of fixtureDocs) {
    writeFileSync(join(fixturesDir, doc.filename), doc.bytes);
    totalFixtureFiles++;
  }

  // Distribute extra clustered vectors across sources so 2a hits vectorTarget cleanly
  const perSourceBulk = Math.max(20, Math.floor(vectorTarget / SOURCES.length));

  for (let sIdx = 0; sIdx < SOURCES.length; sIdx++) {
    const spec = SOURCES[sIdx]!;
    const storesDir = join(dataDir, 'sources', spec.source, '1', 'stores');
    mkdirSync(storesDir, { recursive: true });
    const pfx = spec.archivePrefix ?? '';

    const internalPath = join(storesDir, `${pfx}internal.sqlite`);
    const securePath = join(storesDir, `${pfx}secure_local.sqlite`);
    const publicPath = spec.hasPublic ? join(storesDir, `${pfx}public_safe.sqlite`) : null;

    const internalDb = openInitStore(internalPath, seedTs);
    const secureDb = openInitStore(securePath, seedTs);
    const publicDb = publicPath ? openInitStore(publicPath, seedTs) : null;

    const base = securePath.slice(0, -'.sqlite'.length);
    const ledgerDb = new Database(`${base}.tier-ledger.sqlite`, { create: true });
    ledgerDb.exec(V1_LEDGER_DDL);
    const snifferDb = new Database(`${base}.tier-sniffer.sqlite`, { create: true });
    snifferDb.exec(V1_SNIFFER_DDL);
    const secretsDb = new Database(`${base}.secret-locations.sqlite`, { create: true });
    secretsDb.exec(V1_SECRETS_DDL);

    // 1. Representative items covering ALL 9 MECE Test 4 buckets + Test 1a categories
    const addCore = (
      id: string,
      opts: Partial<Parameters<typeof insertItemWithChunk>[0]> & {
        storeDb: Database;
        trustDomain: 'public_safe' | 'internal' | 'secure_local';
        title: string;
        text: string;
        ledgerTier: 'public' | 'private' | 'secure' | 'secrets';
        decidedBy: string;
        reasons: string[];
      },
    ) => {
      insertItemWithChunk({
        ledgerDb,
        snifferDb,
        secretsDb,
        spec,
        itemId: id,
        conv: opts.conv ?? `conv-${sIdx}`,
        searchText: opts.searchText ?? `${spec.source} synthetic context`,
        locatorUri: opts.locatorUri ?? `/${spec.provider}/${id}`,
        mimeType: opts.mimeType ?? 'text/plain',
        ...opts,
      });
    };

    // Bucket 1: Secret
    addCore('secret-1', {
      storeDb: secureDb,
      trustDomain: 'secure_local',
      title: 'Credential notice',
      text: '',
      ledgerTier: 'secrets',
      decidedBy: 'secret_detector',
      reasons: ['secret:detected'],
    });
    // Bucket 2: Held / pending
    addCore('pending-1', {
      storeDb: secureDb,
      trustDomain: 'secure_local',
      title: 'Awaiting review',
      text: 'Pending item text awaiting classification review.',
      ledgerTier: 'secure',
      decidedBy: 'default',
      reasons: ['content:pending'],
      contentPending: 1,
    });
    // Bucket 3: Private settled (v1 'secure' -> 2.0 Secure)
    addCore('private-settled-1', {
      storeDb: secureDb,
      trustDomain: 'secure_local',
      title: 'Private medical memo',
      text: makeLongText(rng, 'private-memo', 1600),
      ledgerTier: 'secure',
      decidedBy: 'sniffer',
      reasons: ['content:sniffer:v1:private'],
      useDeterministicTextEmbed: true,
    });
    // Bucket 4: Lowest manual override (v1 'private' = Personal)
    addCore('manual-personal-1', {
      storeDb: internalDb,
      trustDomain: 'internal',
      title: 'Owner marked personal guide',
      text: makeLongText(rng, 'manual-guide', 1900),
      ledgerTier: 'private',
      decidedBy: 'override',
      reasons: ['override:item:private'],
      overrideTier: 'private',
    });
    // Bucket 5: Lowest owner rule
    addCore('rule-personal-1', {
      storeDb: internalDb,
      trustDomain: 'internal',
      title: 'Published folder note',
      locatorUri: spec.provider === 'dropbox' ? '/published/handbook.md' : `/${spec.provider}/rule-1`,
      senderLabel: spec.provider === 'gmail' ? 'digest@newsletter.synthetic.example' : undefined,
      text: makeLongText(rng, 'owner-rule', 1750),
      ledgerTier: 'private',
      decidedBy: 'owner_rule',
      reasons: ['metadata:owner_rule:pathPrefix:rule-public-notes:force'],
    });
    // Bucket 6: Lowest no text / names only
    addCore('names-only-1', {
      storeDb: internalDb,
      trustDomain: 'internal',
      title: 'Empty attachment placeholder',
      text: '',
      ledgerTier: 'private',
      decidedBy: 'default',
      reasons: ['content:names_only'],
    });
    // Bucket 7: Lowest short <= 1200 (including non-English for Test 1a!)
    const shortTexts: Array<[string, string, string]> = [
      ['short-en-1', 'Quick chat check-in', 'Hey, are we still meeting at 3pm near the coffee shop?'],
      ['short-es-1', 'Nota en espanol', 'Hola equipo, el informe semanal del proyecto esta listo para revision hoy.'],
      ['short-ja-1', '日本語メモ', '明日の午後三時にプロジェクトの進捗会議を行います。資料を確認してください。'],
    ];
    for (const [sid, stitle, stext] of shortTexts) {
      addCore(sid, {
        storeDb: internalDb,
        trustDomain: 'internal',
        title: stitle,
        text: stext,
        ledgerTier: 'private',
        decidedBy: 'sniffer',
        reasons: [`content:sha256:${sha256Hex(stext)}`, 'content:sniffer:v1:personal'],
        useDeterministicTextEmbed: true,
      });
    }
    // Bucket 8: Lowest long > 1200 with ALL window verdicts stored
    for (let i = 0; i < 2; i++) {
      addCore(`long-verdicted-${i}`, {
        storeDb: internalDb,
        trustDomain: 'internal',
        title: `Long reviewed doc ${i + 1}`,
        text: makeLongText(rng, 'verdicted-doc', 2600 + i * 700),
        ledgerTier: 'private',
        decidedBy: 'sniffer',
        reasons: ['content:sniffer:v1:personal'],
        addAllWindowVerdicts: true,
        useDeterministicTextEmbed: true,
      });
    }
    // Bucket 9 (Test 4 target): Lowest long > 1200 MISSING at least one window verdict
    for (let i = 0; i < 4; i++) {
      addCore(`long-missing-${i}`, {
        storeDb: internalDb,
        trustDomain: 'internal',
        title: `Long excerpt-only doc ${i + 1}`,
        text: makeLongText(rng, 'excerpt-only', 1800 + i * 1100),
        ledgerTier: 'private',
        decidedBy: 'sniffer',
        reasons: ['content:sniffer:v1:personal'],
        addPartialWindowVerdicts: i % 2 === 0,
        useDeterministicTextEmbed: i === 0,
      });
    }

    // Add a superseded duplicate row in secure_local for one internal item to prove deduplication!
    secureDb
      .query(
        `INSERT INTO items (
          provider, family, account_scope, provider_item_id, provider_conversation_id,
          local_item_id, title, search_text, locator_uri, mime_type,
          authored_at, updated_at, fetched_at, indexed_at, content_hash,
          trust_tier, tombstoned, sync_run_id
        ) VALUES (?, ?, 'acct-1', 'long-missing-0', ?, ?, 'Superseded copy', 'dup', '/dup', 'text/plain', ?, ?, ?, ?, 'oldhash', 'S4', 0, 'run-1')`,
      )
      .run(spec.provider, spec.family, `conv-${sIdx}`, `${spec.provider}:long-missing-0:old`, seedTs, seedTs, seedTs, seedTs);
    ledgerDb
      .query(
        `INSERT OR IGNORE INTO tier_copies (
          provider, account_scope, conversation_key, provider_item_id,
          corpus_id, trust_domain, layers, copy_state, updated_at
        ) VALUES (?, 'acct-1', ?, 'long-missing-0', ?, 'secure_local', 'both', 'superseded', ?)`,
      )
      .run(spec.provider, `conv-${sIdx}`, `${spec.source}:secure_local`, seedTs);

    // Attach the 5 photos to dropbox.files & telegram.messages
    if (spec.source === 'dropbox.files') {
      for (let p = 0; p < photos.length; p++) {
        const ph = photos[p]!;
        addCore(`photo-${p}`, {
          storeDb: internalDb,
          trustDomain: 'internal',
          title: `Synthetic photo ${p + 1}.jpg`,
          mimeType: 'image/jpeg',
          locatorUri: `/photos/photo-${p + 1}.jpg`,
          text: ph.ocr,
          ledgerTier: 'private',
          decidedBy: 'sniffer',
          reasons: ['content:sniffer:v1:personal'],
          mediaPath: ph.path,
          mediaSha256: ph.sha256,
          mediaBytes: ph.bytes,
          useDeterministicTextEmbed: true,
        });
      }
    }

    // Attach Test 8 fixture files to local.files so locator_uri resolves offline on disk
    if (spec.source === 'local.files') {
      for (let f = 0; f < fixtureDocs.length; f++) {
        const doc = fixtureDocs[f]!;
        addCore(`fixture-${f}`, {
          storeDb: internalDb,
          trustDomain: 'internal',
          title: doc.filename,
          mimeType: doc.mimeType,
          locatorUri: join(fixturesDir, doc.filename),
          text: doc.storedText,
          ledgerTier: 'private',
          decidedBy: 'sniffer',
          reasons: ['content:sniffer:v1:personal'],
        });
      }
    }

    // Bulk clustered items for Test 2a vector search & Test 7 reranker sampling
    internalDb.exec('BEGIN');
    ledgerDb.exec('BEGIN');
    for (let b = 0; b < perSourceBulk; b++) {
      const text = `Synthetic ${spec.source} message ${b} covering topic ${b % 16} with details about milestone planning and storage checks.`;
      addCore(`bulk-${b}`, {
        storeDb: internalDb,
        trustDomain: 'internal',
        conv: `conv-${b % 10}`,
        title: `Bulk item ${b}`,
        text,
        ledgerTier: 'private',
        decidedBy: 'sniffer',
        reasons: [`content:sha256:${sha256Hex(text)}`, 'content:sniffer:v1:personal'],
        clusterIdx: b % 16,
      });
    }
    internalDb.exec('COMMIT');
    ledgerDb.exec('COMMIT');

    internalDb.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    secureDb.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    publicDb?.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    ledgerDb.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    snifferDb.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    secretsDb.exec('PRAGMA wal_checkpoint(TRUNCATE);');

    internalDb.close();
    secureDb.close();
    publicDb?.close();
    ledgerDb.close();
    snifferDb.close();
    secretsDb.close();
  }

  const payload = {
    test_id: 'generate' as const,
    status: 'ok' as const,
    data_mode: 'synthetic' as const,
    platform: detectPlatform(),
    arch: detectArch(),
    seed,
    elapsed_ms: round(nowMs() - t0, 2),
    errors,
    sources_created: SOURCES.length,
    items_created: totalItems,
    chunks_created: totalChunks,
    vectors_created: totalVectors,
    photos_created: totalPhotos,
    fixture_files_created: totalFixtureFiles,
    per_source_items: perSourceItems,
  };
  writeValidatedResult(outDir, 'generate', payload);
  console.log(`Generated synthetic v1 data in ${dataDir}: ${totalItems} items, ${totalVectors} vectors, ${totalPhotos} photos, ${totalFixtureFiles} fixture files`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
