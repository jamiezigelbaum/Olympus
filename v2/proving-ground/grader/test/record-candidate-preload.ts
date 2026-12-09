// Feed a made-up candidate to the CLI's actual schema and verdict path.
// run.ts has no saved-record input. The preload intervenes at the point where
// the CLI hands its own record to Ajv, before any schema or evidence checks.
import { readFileSync, writeFileSync } from 'node:fs';
import { Ajv } from 'ajv';
import type { MilestoneRecord, TargetRow } from '../record.ts';

export type RecordMutation =
  | { kind: 'unknown field' | 'wrong type' | 'duplicate target ID' | 'duplicate ask ID' }
  | {
      target: string;
      kind:
        | 'missing row'
        | 'failed row'
        | 'unmeasured row'
        | 'missing file'
        | 'changed byte'
        | 'changed byte in unsealed evidence'
        | 'below samples'
        | 'below window';
      source?: Pick<TargetRow, 'source_file' | 'sha256'>;
      minimum?: number;
    };
type Plan = { mutation?: RecordMutation; savedFile?: string; appliedFile: string };

const { mutation, savedFile, appliedFile }: Plan = JSON.parse(
  readFileSync(process.env.LH_RECORD_PLAN!, 'utf8'),
);

function isRecord(value: unknown): value is MilestoneRecord {
  return (
    typeof value === 'object' &&
    value !== null &&
    'protected_file_checksums' in value &&
    'targets' in value &&
    'asks' in value
  );
}

function mutate(record: MilestoneRecord) {
  if (!mutation) throw new Error('test plan lacks a mutation');
  if ('target' in mutation) {
    const row = record.targets.find(({ id }) => id === mutation.target)!;
    if (!row) throw new Error('test target not found: ' + mutation.target);
    switch (mutation.kind) {
      case 'missing row':
        record.targets.splice(record.targets.indexOf(row), 1);
        break;
      case 'failed row':
        row.status = 'fail';
        break;
      case 'unmeasured row':
        row.measured = null;
        row.sample_count = 0;
        break;
      case 'missing file':
      case 'changed byte':
      case 'changed byte in unsealed evidence':
        Object.assign(row, mutation.source);
        break;
      case 'below samples':
        row.sample_count = mutation.minimum! - 1;
        break;
      case 'below window':
        if (row.id === 'P13') record.indexing_rss_slope.duration_sec = mutation.minimum! - 1;
        else row.duration_sec = mutation.minimum! - 1;
        break;
    }
  } else {
    switch (mutation.kind) {
      case 'unknown field':
        Object.assign(record, { unexpected_field: true });
        break;
      case 'wrong type':
        Object.assign(record.package_lines, {
          threshold_lines: String(record.package_lines.threshold_lines),
        });
        break;
      case 'duplicate target ID':
        record.targets.push({ ...record.targets[0]!, name: 'made-up duplicate' });
        break;
      case 'duplicate ask ID':
        Object.assign(record.asks.results[1]!, { id: record.asks.results[0]!.id });
        break;
    }
  }
}

const compile = Ajv.prototype.compile;
let applied = false;
Ajv.prototype.compile = function (...args: Parameters<typeof compile>) {
  const validate = compile.apply(this, args);
  return new Proxy(validate, {
    apply(check, thisArg, values) {
      if (!applied && isRecord(values[0])) {
        if (savedFile) {
          const saved = JSON.parse(readFileSync(savedFile, 'utf8'));
          applied = true;
          writeFileSync(appliedFile, 'applied\n', { flag: 'wx' });
          // Match the object the CLI will serialize as well as what it validates.
          for (const key of Object.keys(values[0])) Reflect.deleteProperty(values[0], key);
          Object.assign(values[0], saved);
          return Reflect.apply(check, thisArg, values);
        }
        mutate(values[0]);
        applied = true;
        writeFileSync(appliedFile, 'applied\n', { flag: 'wx' });
      }
      return Reflect.apply(check, thisArg, values);
    },
  });
} as typeof compile;
