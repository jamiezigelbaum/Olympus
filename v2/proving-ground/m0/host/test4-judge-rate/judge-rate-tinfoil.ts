/**
 * M0 Test 4, Tinfoil arm: the same 600 made-up windows as judge-rate.ts (same seed,
 * same generator and call order), judged one at a time through Tinfoil Decision
 * medium (`decision-medium`, the attested /v1/decisions endpoint) with v1's Tinfoil
 * judge prompt: the material alone as input and tinfoilDecisionInstructions('content')
 * as the one choice question, exactly as src/workers/classification/sniffer-tinfoil.ts
 * sends it, over the production attested transport (createTinfoilFetch).
 * Records windows a minute per size, provider-reported input/output tokens, and
 * cost at $0.06 per million input tokens (TINFOIL_PRICES['decision-medium']).
 * A 429 is waited out (Retry-After) and the same window retried; waits count in the
 * elapsed time and are reported. A parse failure is a reply without exactly one
 * valid Personal/Private probability pair (production holds those Private).
 *
 *   TINFOIL_API_KEY=... bun judge-rate-tinfoil.ts <out-dir> [windows-per-size=200]
 * Env: M0_SEED (default 20261208).
 */
import { mkdirSync, renameSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { SeededRng } from '../../lib/rng.ts';
import { validateAgainstSchema, type FieldSchema } from '../common/validate-result.ts';
import { createTinfoilFetch, TINFOIL_JUDGE_MODEL, TINFOIL_PRICES, TinfoilLimitError } from '../../../../../src/core/analyst-tinfoil.ts';
import { tinfoilDecisionInstructions } from '../../../../../src/workers/classification/sniffer-tinfoil.ts';

// ---- made-up text (English and Portuguese), deterministic ----
const EN = {
  names: ['Marta', 'Daniel', 'Priya', 'Tomas', 'Elena', 'Jonah', 'Wei', 'Sofia', 'Hugo', 'Nadia'],
  things: ['the garden fence', 'the quarterly budget', 'the school pickup rota', 'the broken dishwasher', 'the trip to the coast', 'the community newsletter', 'the new bookshelf', 'the car service', 'the choir rehearsal', 'the spare bike'],
  openers: ['Quick note about', 'Following up on', 'I was thinking about', 'Reminder regarding', 'Thanks again for', 'Could we revisit', 'Just so you know,'],
  mids: ['we agreed to meet on Thursday', 'the plan changed a little', 'nothing is urgent', 'I will bring the paperwork', 'it should be sorted by the weekend', 'there are two options left', 'the neighbours said it is fine', 'I still need a quote'],
  tails: ['Let me know what works.', 'No rush on this.', 'I will write again on Monday.', 'Talk soon.', 'Thanks for your patience.', 'See you at the usual place.'],
};
const PT = {
  names: ['Ana', 'Rui', 'Beatriz', 'Tiago', 'Inês', 'Miguel', 'Carolina', 'Duarte', 'Leonor', 'Pedro'],
  things: ['o portão do jardim', 'o orçamento do trimestre', 'a escala da escola', 'a máquina de lavar loiça avariada', 'a viagem à costa', 'o boletim da associação', 'a estante nova', 'a revisão do carro', 'o ensaio do coro', 'a bicicleta suplente'],
  openers: ['Só uma nota sobre', 'A propósito de', 'Estive a pensar em', 'Lembrete acerca de', 'Obrigada outra vez por', 'Podemos voltar a falar de', 'Para que saibas,'],
  mids: ['combinámos encontrar-nos na quinta-feira', 'o plano mudou um pouco', 'nada é urgente', 'levo a papelada comigo', 'deve ficar resolvido até ao fim de semana', 'restam duas opções', 'os vizinhos disseram que não há problema', 'ainda preciso de um orçamento'],
  tails: ['Diz-me o que for melhor.', 'Sem pressa.', 'Escrevo outra vez na segunda.', 'Até breve.', 'Obrigada pela paciência.', 'Vemo-nos no sítio do costume.'],
};
function pick<T>(r: SeededRng, a: readonly T[]): T { return a[r.int(a.length)]!; }
function sentence(r: SeededRng, L: typeof EN): string {
  const n = r.int(1000);
  return `${pick(r, L.openers)} ${pick(r, L.things)}, ${pick(r, L.mids)} (${pick(r, L.names)}, ref ${n}). ${r.int(3) === 0 ? pick(r, L.tails) + ' ' : ''}`;
}
function makeWindow(r: SeededRng, chars: number, pt: boolean): { names: string; text: string } {
  const L = pt ? PT : EN;
  let s = '';
  while (s.length < chars) s += sentence(r, L);
  return { names: `${pt ? 'Nota' : 'Note'} ${pick(r, L.things)} - ${pick(r, L.names)}`, text: s.slice(0, chars) };
}
const SIZES = [1200, 2000, 4000] as const;
const PRICE_IN = TINFOIL_PRICES[TINFOIL_JUDGE_MODEL]!.input; // USD per 1M input tokens
const num: FieldSchema = { kind: 'number' };
const int: FieldSchema = { kind: 'number', integer: true };
const nnum: FieldSchema = { kind: 'nullable', inner: num };
const SCHEMA: FieldSchema = {
  kind: 'object',
  properties: {
    test_id: { kind: 'enum', values: ['4-rate-tinfoil'] },
    status: { kind: 'enum', values: ['ok', 'partial', 'failed'] },
    platform: { kind: 'enum', values: ['linux', 'darwin'] },
    model: { kind: 'enum', values: ['decision-medium'] },
    seed: int, concurrency: int, windows_per_size: int,
    price_input_usd_per_million: num,
    input_tokens_total: int, output_tokens_total: int, cost_usd_total: num,
    sizes: {
      kind: 'array', maxItems: 3,
      item: {
        kind: 'object',
        properties: {
          chars: int, windows: int, english_windows: int, portuguese_windows: int,
          elapsed_ms: num, windows_per_min: nnum, latency_p50_ms: nnum, latency_p95_ms: nnum, latency_max_ms: nnum,
          input_tokens_total: int, input_tokens_mean: nnum, output_tokens_total: int, cost_usd: num,
          rate_limit_waits: int, rate_limit_wait_ms: num,
          parse_failures: int, http_errors: int, private_verdicts: int, personal_verdicts: int,
        },
      },
    },
  },
};
const pct = (xs: number[], p: number) => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)]!; };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const outDir = process.argv[2];
  const perSize = Number(process.argv[3] ?? 200);
  if (!outDir || !Number.isInteger(perSize) || perSize < 1) { console.error('usage: judge-rate-tinfoil.ts <out-dir> [windows-per-size]'); process.exit(2); }
  const apiKey = process.env.TINFOIL_API_KEY?.trim();
  if (!apiKey) { console.error('Set TINFOIL_API_KEY (never printed).'); process.exit(2); }
  const seed = Number(process.env.M0_SEED ?? 20261208);
  mkdirSync(outDir, { recursive: true });
  // Status and cache-seed files go to a throwaway data root, never an install's.
  const env = { ...process.env, XDG_DATA_HOME: join(outDir, 'xdg') };
  mkdirSync(join(env.XDG_DATA_HOME, 'openclaw', 'olympus'), { recursive: true });
  let usage = { input: 0, output: 0, seen: false };
  const send = createTinfoilFetch({ apiKey, env, timeoutMs: 120_000, wrapFetch: (inner) => async (url, init) => {
    const response = await inner(url, init);
    try {
      const u = (await response.clone().json() as { usage?: { input_tokens?: number; output_tokens?: number; prompt_tokens?: number; completion_tokens?: number } }).usage;
      if (u) { usage.seen = true; usage.input = u.input_tokens ?? u.prompt_tokens ?? 0; usage.output = u.output_tokens ?? u.completion_tokens ?? 0; }
    } catch { /* no usage; never keep body text */ }
    return response;
  } });
  const instructions = tinfoilDecisionInstructions('content');

  const rng = new SeededRng(seed);
  const t0 = Date.now();
  const sizes: Array<Record<string, number | null>> = [];
  let anyFail = false, inAll = 0, outAll = 0, noUsage = 0;
  for (const chars of SIZES) {
    const lat: number[] = [];
    let inTok = 0, outTok = 0, parseFail = 0, httpErr = 0, priv = 0, pers = 0, en = 0, pt = 0, waits = 0, waitMs = 0;
    const s0 = Date.now();
    for (let i = 0; i < perSize; i++) {
      const isPt = i % 2 === 1;
      const w = makeWindow(rng, chars, isPt);
      if (isPt) pt++; else en++;
      const material = `Names: ${w.names}\nExcerpt: ${w.text}`;
      for (let attempt = 0; ; attempt++) {
        usage = { input: 0, output: 0, seen: false };
        const c0 = performance.now();
        try {
          const response = await send('https://tinfoil.invalid/v1/decisions', { method: 'POST', body: JSON.stringify({
            model: TINFOIL_JUDGE_MODEL, input: material,
            questions: [{ type: 'choice', name: 'tier', instructions, choices: [{ value: 'Personal' }, { value: 'Private' }] }],
          }) });
          lat.push(performance.now() - c0);
          if (!usage.seen) noUsage++;
          inTok += usage.input; outTok += usage.output;
          let chance: number | undefined;
          try {
            const data = await response.json() as { answers?: Array<{ type?: string; name?: string; refusal?: unknown; error?: unknown; probabilities?: Array<{ value?: string; probability?: number }> }> };
            const a = Array.isArray(data.answers) && data.answers.length === 1 ? data.answers[0] : undefined;
            const ps = a && a.type === 'choice' && a.name === 'tier' && a.refusal == null && a.error == null ? a.probabilities : undefined;
            if (ps?.length === 2 && ps.every((p) => typeof p.probability === 'number' && p.probability >= 0 && p.probability <= 1)
              && ps.some((p) => p.value === 'Private') && ps.some((p) => p.value === 'Personal')) chance = ps.find((p) => p.value === 'Private')!.probability;
          } catch { /* parse failure */ }
          if (chance === undefined) parseFail++; else if (chance >= 0.5) priv++; else pers++;
          break;
        } catch (e) {
          if (e instanceof TinfoilLimitError && e.status === 429 && attempt < 12) {
            const s = Number(e.retryAfter ?? '1');
            const ms = Math.max(1, Number.isFinite(s) ? s : 1) * 1000 + Math.random() * 300;
            waits++; waitMs += ms; await sleep(ms); continue;
          }
          httpErr++;
          if (httpErr <= 3) console.error(`call failed: ${String((e as Error)?.name)} ${String((e as Error)?.message ?? '').slice(0, 160)}`);
          break;
        }
      }
    }
    const ms = Date.now() - s0;
    if (httpErr || parseFail) anyFail = true;
    inAll += inTok; outAll += outTok;
    sizes.push({
      chars, windows: perSize, english_windows: en, portuguese_windows: pt, elapsed_ms: ms,
      windows_per_min: lat.length ? Math.round((lat.length / (ms / 60000)) * 100) / 100 : null,
      latency_p50_ms: pct(lat, 0.5), latency_p95_ms: pct(lat, 0.95), latency_max_ms: lat.length ? Math.max(...lat) : null,
      input_tokens_total: inTok, input_tokens_mean: lat.length ? Math.round(inTok / lat.length) : null, output_tokens_total: outTok,
      cost_usd: Math.round((inTok / 1e6) * PRICE_IN * 1e6) / 1e6,
      rate_limit_waits: waits, rate_limit_wait_ms: Math.round(waitMs),
      parse_failures: parseFail, http_errors: httpErr, private_verdicts: priv, personal_verdicts: pers,
    });
    console.log(`size ${chars}: ${JSON.stringify(sizes.at(-1))}`);
  }
  if (noUsage) { anyFail = true; console.error(`${noUsage} replies carried no usage`); }
  const result = {
    test_id: '4-rate-tinfoil', status: sizes.every((s) => s.windows_per_min === null) ? 'failed' : anyFail ? 'partial' : 'ok',
    platform: process.platform === 'darwin' ? 'darwin' : 'linux', model: TINFOIL_JUDGE_MODEL,
    seed, concurrency: 1, windows_per_size: perSize, price_input_usd_per_million: PRICE_IN,
    input_tokens_total: inAll, output_tokens_total: outAll, cost_usd_total: Math.round((inAll / 1e6) * PRICE_IN * 1e6) / 1e6,
    sizes,
  };
  const v = validateAgainstSchema(result, SCHEMA);
  const target = join(outDir, '4-rate-tinfoil.json');
  if (!v.ok) { if (existsSync(target)) rmSync(target); console.error('validation_failed', v.issues.slice(0, 5)); process.exit(1); }
  const tmp = `${target}.tmp.${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(result, null, 2)}\n`, 'utf8');
  renameSync(tmp, target);
  console.log(`wrote ${target} total_ms=${Date.now() - t0}`);
}
main().catch((e) => { console.error(String(e?.message ?? e).slice(0, 200)); process.exit(1); });
