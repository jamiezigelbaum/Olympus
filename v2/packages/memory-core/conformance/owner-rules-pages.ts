import { DEFAULT_LIMITS } from '../src/limits.ts';
import type { Store } from '../src/contracts/store.ts';
import type { OwnerRule } from '../src/types.ts';

type RuleFilter = Parameters<Store['listOwnerRules']>[0];

/** Every rule the filter names, by following `listOwnerRules`' pages (L0 Amendment 41). */
export async function allOwnerRules(
  store: Store,
  filter: RuleFilter = null,
): Promise<readonly OwnerRule[]> {
  const rules: OwnerRule[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await store.listOwnerRules(filter, {
      limit: DEFAULT_LIMITS.STORE_PAGE_ROWS,
      ...(cursor ? { cursor } : {}),
    });
    rules.push(...page.rules);
    if (page.next_cursor === null) return rules;
    cursor = page.next_cursor;
  }
}
