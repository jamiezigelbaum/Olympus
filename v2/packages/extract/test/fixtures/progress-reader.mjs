// Zero-dependency reader child fixture for deterministic stall-reset timing on both Bun and Node.
import { readFile } from 'node:fs/promises';

const IPC = '\u001eOLYMPUS_EXTRACT:';
const chunks = [];
for await (const c of process.stdin) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c)));
const { req } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
process.stdout.write(`${IPC}{"type":"progress"}\n`);
const [ticksStr, intervalStr] = (await readFile(req.file_path, 'utf8')).trim().split(',');
const ticks = Number(ticksStr) || 8;
const intervalMs = Number(intervalStr) || 120;
for (let i = 0; i < ticks; i += 1) {
  await new Promise((r) => setTimeout(r, intervalMs));
  process.stdout.write(`${IPC}{"type":"progress"}\n`);
}
const result = { status: 'ready', text: `progress-ok:${ticks}`, partial: false };
await new Promise((res, rej) => process.stdout.write(`${IPC}${JSON.stringify({ type: 'result', result })}\n`, (e) => (e ? rej(e) : res())));
