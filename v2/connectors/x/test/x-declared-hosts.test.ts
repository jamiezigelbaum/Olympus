import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createScriptedConnectorContext } from '@olympus/memory-core/conformance/connector';
import { PEOPLE, PLANTED_FACTS, X_FOLDERS } from '../../../proving-ground/archive/world.ts';
import { expect, test, withTempDir } from '../../../testkit.ts';
import { createXConnector } from '../src/index.ts';

async function syncWithArchive(connector: ReturnType<typeof createXConnector>) {
  const owner = PEOPLE[0]!;
  const folder = X_FOLDERS[0]!;
  const bookmark = { id: '910000000001', text: PLANTED_FACTS.xFresh1MinFact, author_id: owner.id };
  const bookmarks = `/2/users/${owner.id}/bookmarks`;
  const folders = `${bookmarks}/folders`;
  const responses = {
    '/2/users/me': { data: { id: owner.id, name: owner.name } },
    [bookmarks]: { data: [bookmark] },
    [folders]: { data: [{ id: folder.id, name: folder.id }] },
    [`${folders}/${folder.id}`]: { data: [{ id: bookmark.id }] },
  };

  return withTempDir('olympus-x-declared-hosts-', async (dir) => {
    const path = join(dir, 'x-bookmarks.json');
    await writeFile(path, JSON.stringify(responses));
    const fixture = JSON.parse(await readFile(path, 'utf8')) as typeof responses;
    const run = createScriptedConnectorContext('x', {
      partId: 'bookmarks',
      http: connector.descriptor.http,
      httpHandler(req) {
        const { pathname } = new URL(req.url);
        if (!Object.hasOwn(fixture, pathname))
          throw new Error(`Unexpected fixture route: ${pathname}`);
        return {
          outcome: 'ok',
          status: 200,
          headers: {},
          bodyText: JSON.stringify(fixture[pathname]),
        };
      },
    });
    const result = await connector.sync(run.ctx);
    return {
      result,
      requests: run.httpCalls,
      bookmarkId: bookmark.id,
      batches: run.emittedBatches,
    };
  });
}

for (const [label, apiBaseUrl] of [
  ['loopback', 'http://127.0.0.1:49152/2'],
  ['HTTPS', 'https://x-stand-in.example/2/'],
] as const) {
  test(`L6: ${label} stand-in is the only declared and signed sync origin`, async () => {
    const connector = createXConnector({ apiBaseUrl });
    const origin = new URL(apiBaseUrl).origin;
    const { result, requests, bookmarkId, batches } = await syncWithArchive(connector);

    expect(connector.descriptor.http?.signed).toEqual([origin]);
    expect(connector.descriptor.http?.open ?? []).toEqual([]);
    if (result.outcome !== 'ok') throw new Error(`Stand-in sync failed: ${result.message}`);
    expect(batches.flatMap(({ items }) => items.map(({ external_id }) => external_id))).toEqual([
      bookmarkId,
    ]);
    expect([...new Set(requests.map(({ url }) => new URL(url).origin))]).toEqual([origin]);
  });
}

test('L6: omitted base address declares signed X API and open pbs.twimg.com media origin', () => {
  const { http } = createXConnector().descriptor;
  expect(http?.signed).toEqual(['https://api.x.com']);
  expect(http?.open).toEqual(['https://pbs.twimg.com']);
});

test('L6: X source files do not read the API base address from environment or settings', async () => {
  const src = fileURLToPath(new URL('../src/', import.meta.url));
  const files = (await readdir(src, { recursive: true })).filter((path) => path.endsWith('.ts'));
  expect(files.length).toBeGreaterThan(0);

  // The connector takes options from its caller and has no settings or file-reading dependency.
  const forbidden = [
    /\b(?:process|Bun)\s*(?:\??\.\s*env\b|(?:\?\.)?\s*\[\s*['"]env['"]\s*\])/,
    /\bsettings\s*(?:\??\.|\[)|['"][^'"\r\n]*\bsettings(?:\.[\w.]+)?['"]/i,
    /['"](?:node:)?fs(?:\/promises)?['"]|\bBun\s*\.\s*file\b/,
  ];
  const violations = [];
  for (const file of files.sort()) {
    const source = await readFile(join(src, file), 'utf8');
    for (const pattern of forbidden) {
      const match = pattern.exec(source);
      if (match)
        violations.push(`${file}:${source.slice(0, match.index).split('\n').length}: ${match[0]}`);
    }
  }
  expect(violations).toEqual([]);
});
