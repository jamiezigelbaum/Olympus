// Bun's preload redirects grader filesystem imports through wrappers over the real APIs.
// Run only as the grader CLI's preload, with all trace paths in its scratch area.
import childProcess from 'node:child_process';
import fs from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

type Plan = {
  watched: string[];
  outputs: string[];
  trace: string;
  allDisk?: boolean;
  inputSubstitutions?: Record<string, string>;
};

const plan: Plan = JSON.parse(fs.readFileSync(process.env.LH_FS_PLAN!, 'utf8'));
const watched = new Set(plan.watched);
const outputs = new Set(plan.outputs);
const append = fs.appendFileSync;
const report = (operation: string, path: string, detail?: unknown) =>
  append(plan.trace, JSON.stringify({ operation, path, detail }) + '\n');

const descriptors = new Map<number, string>();
function pathOf(file: unknown): string | undefined {
  if (typeof file === 'number') return descriptors.get(file);
  if (typeof file === 'string') return resolve(file);
  if (file instanceof URL) return fileURLToPath(file);
  if (Buffer.isBuffer(file)) return resolve(file.toString());
}

function beforeWrite(path: string | undefined, chunk: unknown) {
  if (!path || !outputs.has(path)) return;
  const bytes =
    typeof chunk === 'string'
      ? Buffer.from(chunk)
      : ArrayBuffer.isView(chunk)
        ? Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
        : null;
  if (!bytes?.length) return;
  report('write payload', path, bytes.toString('base64'));
}

function patch(
  api: object,
  name: string,
  operation:
    | 'open'
    | 'read by path'
    | 'read handle'
    | 'write by path'
    | 'write'
    | 'path operation'
    | 'scan'
    | 'mkdir',
) {
  const methods = api as Record<string, (this: unknown, ...args: unknown[]) => unknown>;
  const original = methods[name]!;
  methods[name] = function (file: unknown, ...args: unknown[]) {
    const path = pathOf(file);
    const byPath = typeof file !== 'number';
    if (operation === 'write' || operation === 'write by path') beforeWrite(path, args[0]);
    if (path && byPath && (plan.allDisk || watched.has(path)) && operation !== 'write') {
      report(operation, path, operation === 'open' || operation === 'mkdir' ? args[0] : name);
    }
    if (path && !byPath && plan.allDisk && ['read by path', 'read handle'].includes(operation)) {
      report('read handle', path, name);
    }
    if (name.startsWith('rename')) {
      const destination = pathOf(args[0]);
      if (destination && watched.has(destination)) report(operation, destination, name);
    }
    const substitute =
      path && (operation === 'open' || operation === 'read by path')
        ? plan.inputSubstitutions?.[path]
        : undefined;
    const result = original.call(this, substitute ?? file, ...args);
    if (operation === 'open' && path && (plan.allDisk || watched.has(path))) {
      if (typeof result === 'number') descriptors.set(result, path);
      if (result instanceof Promise)
        return result.then((handle: fs.promises.FileHandle) => {
          descriptors.set(handle.fd, path);
          const methods = handle as unknown as Record<
            string,
            (this: unknown, ...args: unknown[]) => unknown
          >;
          for (const method of ['write', 'writeFile', 'appendFile'] as const) {
            const write = methods[method]!;
            methods[method] = function (...args) {
              beforeWrite(path, args[0]);
              return write.apply(this, args);
            };
          }
          if (plan.allDisk) {
            for (const method of ['read', 'readFile', 'readv', 'createReadStream'] as const) {
              const read = methods[method]!;
              methods[method] = function (...args) {
                report('read handle', path, method);
                return read.apply(this, args);
              };
            }
          }
          return handle;
        });
    }
    return result;
  };
}

const promises = { ...fs.promises };
const sync = { ...fs, promises };
for (const name of ['openSync', 'open']) patch(sync, name, 'open');
for (const name of ['readFileSync', 'readFile', 'createReadStream'])
  patch(sync, name, 'read by path');
for (const name of [
  'writeFileSync',
  'appendFileSync',
  'writeFile',
  'appendFile',
  'createWriteStream',
])
  patch(sync, name, 'write by path');
for (const name of ['readSync', 'read', 'readvSync', 'readv']) patch(sync, name, 'read handle');
for (const name of ['writeSync', 'write']) patch(sync, name, 'write');
for (const name of [
  'existsSync',
  'statSync',
  'lstatSync',
  'realpathSync',
  'renameSync',
  'truncateSync',
  'exists',
  'stat',
  'lstat',
  'realpath',
  'rename',
  'truncate',
])
  patch(sync, name, 'path operation');
patch(promises, 'open', 'open');
patch(promises, 'readFile', 'read by path');
for (const name of ['writeFile', 'appendFile']) patch(promises, name, 'write by path');
for (const name of ['stat', 'lstat', 'realpath', 'rename', 'truncate'])
  patch(promises, name, 'path operation');
for (const name of ['readdirSync', 'readdir']) patch(sync, name, 'scan');
patch(promises, 'readdir', 'scan');
for (const name of ['mkdirSync', 'mkdir']) patch(sync, name, 'mkdir');
patch(promises, 'mkdir', 'mkdir');
const processes = {
  ...childProcess,
  execFileSync: (...args: Parameters<typeof childProcess.execFileSync>) => {
    if (args[0] === 'git') report('git', args[0], args[1]);
    return Reflect.apply(childProcess.execFileSync, childProcess, args);
  },
};

const provingGround = resolve(import.meta.dir, '../..');
const commonOwnedDirectory = resolve(provingGround, '../packages/memory-core/src/owned-dir.ts');
const productionSources = new RegExp(
  '^(' +
    RegExp.escape(provingGround) +
    '/(?!.*(?:/test/|[.]test[.]ts$)).+[.]ts|' +
    RegExp.escape(commonOwnedDirectory) +
    ')$',
);
Bun.plugin({
  name: 'observe-proving-ground-filesystem',
  setup(build) {
    build.onResolve(
      { filter: /^(sync|promises|processes)$/, namespace: 'lh-traced-fs' },
      ({ path }) => ({
        path,
        namespace: 'lh-traced-fs',
      }),
    );
    build.onLoad(
      { filter: /^(sync|promises|processes)$/, namespace: 'lh-traced-fs' },
      ({ path }) => {
        const wrapped = path === 'processes' ? processes : path === 'sync' ? sync : promises;
        return { exports: { ...wrapped, default: wrapped }, loader: 'object' };
      },
    );
    build.onLoad({ filter: productionSources }, async ({ path }) => {
      const source = await Bun.file(path).text();
      return {
        contents: source
          .replace(/(['"])(?:node:)?fs\/promises\1/g, '$1lh-traced-fs:promises$1')
          .replace(/(['"])(?:node:)?fs\1/g, '$1lh-traced-fs:sync$1')
          .replace(/(['"])(?:node:)?child_process\1/g, '$1lh-traced-fs:processes$1'),
        loader: 'ts',
      };
    });
  },
});
