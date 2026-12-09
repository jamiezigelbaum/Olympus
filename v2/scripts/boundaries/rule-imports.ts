// Rules 1 & 2 boundary checks: v1 isolation, package dependency walls, surface storage isolation,
// and connector import / fetch confinement.

import ts from 'typescript';
import {
  SQL_DRIVER_PACKAGES,
  moduleReExportsStorage,
  resolveExistingRelFile,
  resolveImportRelativeToV2,
  type ModuleEdge,
} from '../check-boundaries-ast.ts';
import { COMPOSITION_ROOT, isTestOrConformance, type AddBreach } from './types.ts';

const SIDE_PACKAGES = new Set(['models', 'extract', 'lifecycle', 'dashboard', 'relay-bridge']);
const CORE_PACKAGES = new Set(['memory-core', 'olympus']);

export function checkImportEdges(params: {
  readonly rootDir: string;
  readonly rel: string;
  readonly owner: string | null;
  readonly edges: readonly ModuleEdge[];
  readonly edgesByFile: ReadonlyMap<string, readonly ModuleEdge[]>;
  readonly knownFiles: ReadonlySet<string>;
  readonly add: AddBreach;
}): void {
  const { rootDir, rel, owner, edges, edgesByFile, knownFiles, add } = params;
  const isConnectorProd = Boolean(owner?.startsWith('connectors/')) && !isTestOrConformance(rel);
  const isSurface =
    rel.startsWith('packages/olympus/src/surfaces/') ||
    rel.startsWith('packages/dashboard/src/') ||
    rel.startsWith('packages/relay-bridge/src/');

  for (const edge of edges) {
    if (edge.isDynamicUnresolved) {
      if (rel !== 'testkit.ts')
        add(1, rel, edge.line, 'unresolved dynamic import/require at v2 boundary');
      continue;
    }
    const spec = edge.specifier!;

    if (
      spec === 'olympus-source-checkout' ||
      spec.startsWith('olympus-source-checkout/') ||
      spec.includes('olympus-v1')
    ) {
      add(1, rel, edge.line, `imports v1 package "${spec}"`);
      continue;
    }
    const resolvedRel = resolveImportRelativeToV2(rootDir, rel, spec);
    if (resolvedRel !== null && resolvedRel.startsWith('..')) {
      add(1, rel, edge.line, `relative import "${spec}" escapes v2/ into v1 tree`);
      continue;
    }

    if ((spec === 'bun:test' || spec === 'node:test') && rel !== 'testkit.ts') {
      add(2, rel, edge.line, `imports test runner "${spec}" outside v2/testkit.ts`);
    }

    const importedPkg = spec.startsWith('@olympus/')
      ? spec.slice('@olympus/'.length).split('/')[0]!
      : resolvedRel?.startsWith('packages/')
        ? resolvedRel.split('/')[1]!
        : null;

    if (owner === 'packages/memory-core') {
      if (importedPkg && importedPkg !== 'memory-core') {
        add(2, rel, edge.line, `memory-core must not import workspace package "${importedPkg}"`);
      }
      if (
        resolvedRel &&
        (resolvedRel.startsWith('connectors/') || resolvedRel.startsWith('tools/'))
      ) {
        add(2, rel, edge.line, `memory-core must not import "${resolvedRel}"`);
      }
      if (
        /^packages\/memory-core\/src\/(store|verbs|queue|scope)\//.test(rel) &&
        spec.includes('extract') &&
        !spec.includes('contracts/extractor') &&
        !edge.isTypeOnly
      ) {
        add(2, rel, edge.line, `core submodule imports extractor implementation "${spec}"`);
      }
    }

    const coreName = owner?.startsWith('packages/') ? owner.slice('packages/'.length) : null;
    if (
      coreName &&
      CORE_PACKAGES.has(coreName) &&
      rel !== COMPOSITION_ROOT &&
      importedPkg &&
      SIDE_PACKAGES.has(importedPkg) &&
      !edge.isTypeOnly
    ) {
      add(
        2,
        rel,
        edge.line,
        `core package "${coreName}" value-imports side package "${importedPkg}" (must be type-only; only ${COMPOSITION_ROOT} may value-import side packages)`,
      );
    }

    if (isSurface) {
      if (SQL_DRIVER_PACKAGES.has(spec)) {
        add(2, rel, edge.line, `surface imports database driver "${spec}"`);
      } else if (!edge.isTypeOnly) {
        const directStore =
          /(^|\/)store(\/|\.ts|$)/.test(spec) ||
          (resolvedRel !== null && resolvedRel.includes('/store/'));
        if (directStore) {
          add(
            2,
            rel,
            edge.line,
            `surface imports store "${spec}" (surfaces must call /v1 API only)`,
          );
        } else {
          const targetFile = resolveExistingRelFile(rootDir, rel, spec, knownFiles);
          const transitiveHit = targetFile
            ? moduleReExportsStorage(targetFile, rootDir, edgesByFile, knownFiles)
            : null;
          if (transitiveHit) {
            add(
              2,
              rel,
              edge.line,
              `surface value-imports barrel "${spec}" re-exporting storage ("${transitiveHit}")`,
            );
          }
        }
      }
    }

    if (isConnectorProd) {
      const isPublicCore = spec === '@olympus/memory-core';
      const isOwnFile =
        resolvedRel !== null && (resolvedRel === owner || resolvedRel.startsWith(`${owner}/`));
      if (!isPublicCore && !isOwnFile) {
        add(
          2,
          rel,
          edge.line,
          `connector "${owner}" imports "${spec}" (only "@olympus/memory-core" and its own files are allowed)`,
        );
      }
    }
  }
}

export function checkConnectorFetchNode(
  node: ts.Node,
  rel: string,
  line: number,
  add: AddBreach,
): void {
  if (
    ts.isCallExpression(node) &&
    ts.isIdentifier(node.expression) &&
    node.expression.text === 'fetch'
  ) {
    add(2, rel, line, 'connector calls global fetch() (must use ctx.http)');
  } else if (
    ts.isPropertyAccessExpression(node) &&
    node.name.text === 'fetch' &&
    ts.isIdentifier(node.expression) &&
    (node.expression.text === 'globalThis' ||
      node.expression.text === 'window' ||
      node.expression.text === 'self')
  ) {
    add(2, rel, line, `connector accesses ${node.expression.text}.fetch (must use ctx.http)`);
  }
}
