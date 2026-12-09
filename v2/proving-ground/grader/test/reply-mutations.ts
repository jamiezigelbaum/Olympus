import type { CheckSpec } from '../../archive/asks.ts';

type WireRow = Record<string, unknown>;
export type Mutation = {
  name: string;
  body: WireRow;
  textPatch?: Record<string, string>;
  control?: WireRow;
};

export function replyMutations(
  body: WireRow,
  checks: readonly CheckSpec[],
  itemTexts: Readonly<Record<string, string>>,
): Mutation[] {
  const mutations: Mutation[] = [
    {
      name: 'change field type',
      body: { ...body, ...('ok' in body ? { ok: 'false' } : { status: ['done'] }) },
    },
    { name: 'add unknown field', body: { ...body, unexpected_field: true } },
  ];
  const ordered = checks.some((check) => check.kind === 'ids_exact_sequence');
  for (const key of ['items', 'messages', 'conversations', 'hits', 'citations']) {
    const rows = body[key] as WireRow[] | undefined;
    if (!rows?.length) continue;
    const dropped = rows.slice(1);
    // A genuinely marked short page can have fewer results and still be correct.
    const cutShort = checks.some((check) => check.kind === 'cut_short_honest');
    mutations.push(
      {
        name: 'drop ID from ' + key,
        body: {
          ...body,
          [key]: dropped,
          ...(cutShort ? { total_matching: dropped.length } : {}),
        },
      },
      { name: 'repeat ID in ' + key, body: { ...body, [key]: [...rows, rows[0]] } },
      {
        name: 'add unknown field to ' + key,
        body: { ...body, [key]: [{ ...rows[0], unexpected_field: true }, ...rows.slice(1)] },
      },
    );
    if (ordered && rows.length > 1) {
      mutations.push({
        name: 'swap ordered IDs in ' + key,
        body: { ...body, [key]: [rows[1], rows[0], ...rows.slice(2)] },
      });
    }
    for (const [index, row] of rows.entries()) {
      const replaceRow = (replacement: WireRow) => ({
        ...body,
        [key]: rows.map((r, i) => (i === index ? replacement : r)),
      });
      if (row.sender && typeof row.sender === 'object') {
        const sender = row.sender as WireRow;
        mutations.push(
          {
            name: 'change sender on ' + row.item_id,
            body: replaceRow({
              ...row,
              sender: { ...sender, display_name: sender.display_name + ' (different)' },
            }),
          },
          {
            name: 'flip from_me on ' + row.item_id,
            body: replaceRow({
              ...row,
              sender: { ...sender, is_from_me: !sender.is_from_me },
            }),
          },
        );
      }
      const span = (key === 'hits' ? row.span : row) as WireRow;
      const id = span.item_id as string;
      const cited = checks.find(
        (check) => check.kind === 'cites_items' && check.expected.includes(id),
      );
      if (cited?.kind !== 'cites_items') continue;
      const text = itemTexts[id]!;
      const start = span.start_char as number;
      const end = span.end_char as number;
      const replaceSpan = (patch: WireRow) =>
        replaceRow(key === 'hits' ? { ...row, span: { ...span, ...patch } } : { ...row, ...patch });
      // Removing whitespace or punctuation can leave a perfectly valid span.
      if (/^[\p{L}\p{N}]{2}/u.test(text.slice(start, end))) {
        mutations.push({
          name: 'cut start of ' + id,
          body: replaceSpan({ start_char: start + 1 }),
        });
      }
      if (/[\p{L}\p{N}]{2}$/u.test(text.slice(start, end))) {
        mutations.push({ name: 'cut end of ' + id, body: replaceSpan({ end_char: end - 1 }) });
      }
      mutations.push({ name: 'extend past ' + id, body: replaceSpan({ end_char: end + 1 }) });
      const needed = cited.item_facts?.[id] ?? cited.fact;
      const facts = typeof needed === 'string' ? [needed] : (needed ?? []);
      const leadingWord = text.match(/^[\p{L}\p{N}]{2,}(?=\s)/u)?.[0];
      if (
        leadingWord &&
        facts.length &&
        facts.every((fact) => text.indexOf(fact, leadingWord.length) >= 0)
      ) {
        mutations.push({
          name: 'extend into preceding token in ' + id,
          control: replaceSpan({ start_char: leadingWord.length }),
          body: replaceSpan({ start_char: leadingWord.length - 1 }),
        });
      }
      for (const fact of facts) {
        const digits = fact.match(/\d[\d,]*/)?.[0]?.replaceAll(',', '');
        if (!digits) continue;
        const written = new RegExp(digits.split('').join(',?'), 'g');
        const variants = [
          ['change digit', digits.replace(/\d/, (digit) => (digit === '1' ? '2' : '1'))],
          ...(digits.length > 1
            ? [['move or add separator', digits.slice(0, -1) + ',' + digits.slice(-1)]]
            : []),
        ] as const;
        for (const [name, replacement] of variants) {
          const changed = text.replace(written, replacement!);
          if (changed === text) continue;
          mutations.push({
            name: name + ' in ' + id,
            body: replaceSpan({ end_char: changed.length }),
            textPatch: { [id]: changed },
          });
        }
      }
    }
  }
  const count = checks.find((check) => check.kind === 'counts_exact');
  if (count)
    mutations.push({
      name: 'change exact count by one',
      body: { ...body, exact_count: count.total + 1 },
    });
  return mutations;
}
