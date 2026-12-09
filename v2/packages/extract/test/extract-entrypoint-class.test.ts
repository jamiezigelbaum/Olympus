import * as extract from '@olympus/extract';
import { expect, test } from '../../../testkit.ts';

const factory = 'createExtractRunner';
const childEntry = 'runReaderChildIfMain';

test('wall 3 exports only the extractor factory and optional reader child entry', () => {
  expect(typeof extract[factory]).toBe('function');
  expect(
    Object.keys(extract)
      .filter((name) => name !== childEntry)
      .sort(),
  ).toEqual([factory]);
  if (childEntry in extract) expect(typeof extract[childEntry]).toBe('function');
});
