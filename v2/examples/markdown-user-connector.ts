#!/usr/bin/env bun
// Example User-Added Connector (< 100 LOC): syncs a directory of Markdown (.md) notes
// to Olympus 2.0 via normalized JSON-lines on stdout (M5, Plan §9, R31).
// Usage: bun examples/markdown-user-connector.ts <notes-dir>

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

interface StdinEnvelope {
  readonly cursor?: { readonly seen?: Record<string, number> };
}

async function readStdin(): Promise<StdinEnvelope> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  return raw ? (JSON.parse(raw) as StdinEnvelope) : {};
}

const dirArg = process.argv[2];
if (!dirArg) {
  process.stderr.write('Usage: markdown-user-connector.ts <notes-dir>\n');
  process.exit(2);
}

const root = resolve(dirArg);
const env = await readStdin();
const prevSeen = env.cursor?.seen ?? {};
const nextSeen: Record<string, number> = {};
const items: Record<string, unknown>[] = [];
const now = Date.now();

for (const name of readdirSync(root).sort()) {
  if (!name.endsWith('.md')) continue;
  const full = join(root, name);
  const st = statSync(full);
  if (!st.isFile()) continue;
  const mtimeMs = Math.trunc(st.mtimeMs);
  nextSeen[name] = mtimeMs;
  if (prevSeen[name] === mtimeMs) continue;
  const body = readFileSync(full, 'utf8');
  const titleMatch = /^#\s+(.+)$/m.exec(body);
  items.push({
    part: 'default',
    external_id: name,
    media_kind: 'document',
    title: titleMatch ? titleMatch[1]!.trim() : basename(name, '.md'),
    body_text: body,
    authored_at: mtimeMs,
    saved_at: mtimeMs,
    status: 'live',
  });
}

// Emit tombstones for files removed since the previous run.
for (const oldName of Object.keys(prevSeen)) {
  if (!(oldName in nextSeen)) {
    items.push({
      part: 'default',
      external_id: oldName,
      media_kind: 'document',
      title: basename(oldName, '.md'),
      body_text: null,
      authored_at: now,
      saved_at: now,
      status: 'deleted',
    });
  }
}

process.stdout.write(`${JSON.stringify({ items, cursor: { seen: nextSeen }, done: true })}\n`);
