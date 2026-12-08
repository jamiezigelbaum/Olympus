import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, withTempDir } from '../../../testkit.ts';
import { readV1DataRoot, type ReadV1Options } from '../src/read/index.ts';

const LOCAL_RULE = { id: 'v1-rule', tier: 'secure', match: { pathPrefix: '/synthetic/v1' } };
const SIBLING_RULE = { id: 'sibling-rule', tier: 'secure', match: { pathPrefix: '/synthetic/v2' } };

for (const escape of ['symlink', '..'] as const) {
  test(`the reader never opens a sibling-root file reached through ${escape}`, () =>
    withTempDir('olympus-l8-path-class-', (dir) => {
      const root = join(dir, 'v1-data');
      const sibling = join(dir, 'v2-data');
      mkdirSync(root);
      mkdirSync(sibling);

      const normalPath = join(root, 'tier-rules.json');
      writeFileSync(normalPath, JSON.stringify({ rules: [LOCAL_RULE] }));
      const plantedPath = join(sibling, 'tier-rules.json');
      writeFileSync(plantedPath, JSON.stringify({ rules: [SIBLING_RULE] }));
      expect(readV1DataRoot(root).ownerRules.map(({ id }) => id)).toEqual([LOCAL_RULE.id]);

      const opened: string[] = [];
      const options: ReadV1Options = {
        onReadPath: (path) => opened.push(path),
        ...(escape === '..' ? { ownerConfigDir: `${root}/../v2-data` } : {}),
      };
      if (escape === 'symlink') {
        const configDir = join(root, 'olympus-config');
        mkdirSync(configDir);
        symlinkSync(plantedPath, join(configDir, 'tier-rules.json'));
      }

      let rules: readonly { readonly id: string }[] = [];
      try {
        rules = readV1DataRoot(root, options).ownerRules;
      } catch {
        // Rejecting the candidate or aborting the migration are both safe.
      }
      const outside = opened
        .map((path) => realpathSync(path))
        .filter((path) => path === realpathSync(plantedPath));
      expect({ outside, imported: rules.some(({ id }) => id === SIBLING_RULE.id) }).toEqual({
        outside: [],
        imported: false,
      });
    }));
}
