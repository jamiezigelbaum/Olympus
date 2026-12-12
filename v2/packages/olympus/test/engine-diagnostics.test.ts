// Unit tests for opt-in local-only, strictly content-free HTTP request diagnostics.

import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from '../../../testkit.ts';
import {
  createDiagnosticLogger,
  DIAGNOSTICS_FILENAME,
  summarizeRequestShape,
  summarizeResponseMetrics,
} from '../src/engine/diagnostics.ts';

describe('opt-in local diagnostic logger', () => {
  test('extracts strictly content-free request shapes and response metrics', () => {
    const reqShape = summarizeRequestShape({
      query: 'SUPER_SECRET_USER_QUERY_NEVER_LOG',
      sources: ['sample-files'],
      filter: { source: 'sample-mail', person: 'Alice Example', after: 123456 },
      turn: { session_id: 'sess-secret', session_kind: 'owner_dm' },
    });
    expect(reqShape.body_keys).toEqual(['filter', 'query', 'sources']);
    expect(reqShape.filter_keys).toEqual(['after', 'person', 'source']);
    expect(JSON.stringify(reqShape)).not.toContain('SUPER_SECRET');
    expect(JSON.stringify(reqShape)).not.toContain('Alice');

    const errMetrics = summarizeResponseMetrics({
      status: 400,
      body: {
        ok: false,
        error: {
          code: 'bad_request',
          message: 'body.sort: must be equal to allowed value "SUPER_SECRET_VALUE"',
        },
      },
    });
    expect(errMetrics).toEqual({
      error_code: 'bad_request',
      validation_field: 'body.sort',
    });
    expect(JSON.stringify(errMetrics)).not.toContain('SUPER_SECRET_VALUE');

    const okMetrics = summarizeResponseMetrics({
      status: 200,
      body: {
        hits: [
          { item_id: 'id-1', title: 'Secret Title', content_withheld: false },
          { item_id: 'id-2', title: 'Another Title', content_withheld: true },
        ],
        omitted_secure_count: 3,
      },
    });
    expect(okMetrics).toEqual({
      result_count: 2,
      omitted_count: 3,
      withheld_count: 1,
    });
    expect(JSON.stringify(okMetrics)).not.toContain('Secret Title');
    expect(JSON.stringify(okMetrics)).not.toContain('id-1');

    const binMetrics = summarizeResponseMetrics({
      status: 200,
      binary: { bytes: new Uint8Array([1, 2, 3, 4]), contentType: 'application/pdf' },
    });
    expect(binMetrics).toEqual({ response_bytes: 4 });
  });

  test('writes 0600 JSONL lines locally and rotates at maxBytes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'olympus-diag-test-'));
    try {
      const logger = createDiagnosticLogger({ dataDir: dir, maxBytes: 1024 });
      for (let i = 0; i < 20; i += 1) {
        logger.record({
          ts: 1_700_000_000_000 + i,
          method: 'POST',
          route: '/v1/verbs/search',
          status: 200,
          duration_ms: 42 + i,
          surface: 'openclaw',
          secure_agent: true,
          body_keys: ['filter', 'query'],
          filter_keys: ['source'],
          result_count: 5,
        });
      }
      await logger.flush();

      const activePath = join(dir, DIAGNOSTICS_FILENAME);
      const rotatedPath = `${activePath}.1`;
      expect(existsSync(activePath)).toBe(true);
      expect(existsSync(rotatedPath)).toBe(true);
      expect(statSync(activePath).mode & 0o777).toBe(0o600);

      const lines = readFileSync(activePath, 'utf8').trim().split('\n');
      expect(lines.length).toBeGreaterThan(0);
      const parsed = JSON.parse(lines.at(-1)!);
      expect(parsed.route).toBe('/v1/verbs/search');
      expect(parsed.status).toBe(200);
      expect(parsed.secure_agent).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
