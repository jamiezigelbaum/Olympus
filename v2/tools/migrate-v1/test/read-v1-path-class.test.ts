import { mkdirSync, realpathSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_LIMITS } from '@olympus/memory-core';
import { expect, test, withTempDir } from '../../../testkit.ts';
import { createV1Reader, type ReadV1Options } from '../src/read/index.ts';
import { plantSettingsCopy } from './settings-writer-fixtures.ts';

const LOCAL_RULE = {
  id: 'v1-rule',
  tier: 'secure',
  strength: 'prior',
  match: { pathPrefix: '/synthetic/v1' },
};
const SIBLING_RULE = {
  id: 'sibling-rule',
  tier: 'secure',
  strength: 'prior',
  match: { pathPrefix: '/synthetic/v2' },
};

for (const escape of ['symlink', '..'] as const) {
  test(`the reader never opens a sibling-root file reached through ${escape}`, () =>
    withTempDir('olympus-l8-path-class-', (dir) => {
      const root = join(dir, 'v1-data');
      const sibling = join(dir, 'v2-data');
      const workDir = join(dir, 'reader-work');
      mkdirSync(root);
      mkdirSync(sibling);
      mkdirSync(workDir, { mode: 0o700 });

      const readRoot = (options?: ReadV1Options, ownerConfigDir: string | null = null) =>
        createV1Reader({
          limits: DEFAULT_LIMITS,
          v1Roots: [root],
          workDir,
          v2DataDir: sibling,
          ownerConfigDir,
        }).readDataRoot(root, options);

      plantSettingsCopy(root, 'tier-rules.json', { rules: [LOCAL_RULE] });
      const plantedPath = plantSettingsCopy(sibling, 'tier-rules.json', { rules: [SIBLING_RULE] });
      expect(readRoot().ownerRules.map(({ id }) => id)).toEqual([LOCAL_RULE.id]);

      const opened: string[] = [];
      const options: ReadV1Options = {
        onReadPath: (path) => opened.push(path),
      };
      const escapedConfigDir = escape === '..' ? `${root}/../v2-data` : null;
      if (escape === 'symlink') {
        const configDir = join(root, 'olympus-config');
        mkdirSync(configDir);
        symlinkSync(plantedPath, join(configDir, 'tier-rules.json'));
      }

      let rules: readonly { readonly id: string }[] = [];
      try {
        rules = readRoot(options, escapedConfigDir).ownerRules;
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
