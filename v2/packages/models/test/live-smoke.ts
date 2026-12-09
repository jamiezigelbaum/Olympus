// Opt-in live smoke test for Venice and Tinfoil on made-up text ONLY.
// Not named *.test.ts so CI never executes it. Run explicitly on xanthos:
//   bun packages/models/test/live-smoke.ts --live

import { execFileSync } from 'node:child_process';
import { DEFAULT_LIMITS, type ModelSpendLedger } from '@olympus/memory-core';
import { createTinfoilProvider, createVeniceProvider, loadModelsRegistry } from '../src/index.ts';

function readSecretInline(name: string): string {
  return execFileSync('secret', ['get', name], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function makeSmokeLedger(): ModelSpendLedger {
  let spent = 0;
  return {
    async checkDailyCap(bucket) {
      return {
        allowed: spent < DEFAULT_LIMITS.PROVIDER_DAILY_CAP_MICROUSD,
        bucket,
        spent_microusd: spent,
        cap_microusd: DEFAULT_LIMITS.PROVIDER_DAILY_CAP_MICROUSD,
      };
    },
    async recordSpend(entry) {
      spent += entry.cost_microusd;
    },
  };
}

async function main(): Promise<void> {
  if (!process.argv.includes('--live')) {
    console.log('Skipped: pass --live to run the opt-in Venice and Tinfoil live smoke checks.');
    return;
  }

  const registry = await loadModelsRegistry();
  const spending = makeSmokeLedger();
  const syntheticInput = {
    question: 'What color is the fictional notebook in the note?',
    system_prompt: 'Answer strictly from the provided evidence in one short sentence.',
    evidence: [
      {
        item_id: 'synthetic-1',
        start_char: 0,
        end_char: 58,
        title: 'Synthetic Note',
        sender_line: null,
        text: 'The fictional notebook on the test desk is cobalt blue.',
        canonical_url: null,
      },
    ],
    max_output_tokens: 64,
  };

  const veniceSpec =
    registry.models['venice-deepseek-v4-flash'] ?? registry.models['venice-kimi-k3'];
  if (!veniceSpec) throw new Error('Missing Venice model entry in default models.yaml');
  const veniceProvider = createVeniceProvider({
    apiKey: readSecretInline('Test Venice API Credentials'),
    limits: DEFAULT_LIMITS,
    spending,
  });
  const veniceRes = await veniceProvider.run('answer', veniceSpec, syntheticInput);
  console.log(
    `[LIVE VENICE OK] model=${veniceRes.model_short_name} provider=${veniceRes.provider} chars=${veniceRes.output.text.length} latency_ms=${veniceRes.latency_ms}`,
  );

  const tinfoilSpec =
    registry.models['tinfoil-deepseek-v4-1-flash'] ?? registry.models['tinfoil-kimi-k3-1-pro'];
  if (!tinfoilSpec) throw new Error('Missing Tinfoil model entry in default models.yaml');
  const tinfoilProvider = createTinfoilProvider({
    apiKey: readSecretInline('tinfoil-api-key'),
    limits: DEFAULT_LIMITS,
    spending,
  });
  const tinfoilRes = await tinfoilProvider.run('answer', tinfoilSpec, syntheticInput);
  console.log(
    `[LIVE TINFOIL OK] model=${tinfoilRes.model_short_name} provider=${tinfoilRes.provider} chars=${tinfoilRes.output.text.length} latency_ms=${tinfoilRes.latency_ms}`,
  );
}

await main();
