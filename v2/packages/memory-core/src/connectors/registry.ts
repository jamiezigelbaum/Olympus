// Connector registry: the ONE place outside v2/connectors/<id>/ where a source id may appear.
// Populated at composition time via `createConnectorRegistry(descriptors)` so memory-core
// never imports connector packages (Plan 4.3 rule 2).

import type { SourceDescriptor } from '../contracts/connector.ts';

export type ConnectorRegistry = readonly SourceDescriptor[];

export interface ConnectorRegistryView {
  readonly descriptors: ConnectorRegistry;
  find(sourceId: string): SourceDescriptor | undefined;
  listSourceIds(): readonly string[];
}

export function createConnectorRegistry(
  descriptors: readonly SourceDescriptor[],
): ConnectorRegistryView {
  const byId = new Map<string, SourceDescriptor>();
  for (const descriptor of descriptors) {
    const id = descriptor.sourceId.trim();
    if (!id) {
      throw new Error('SourceDescriptor requires a non-empty sourceId');
    }
    if (byId.has(id)) {
      throw new Error(`Duplicate sourceId in connector registry: "${id}"`);
    }
    byId.set(id, descriptor);
  }
  const frozen = Object.freeze([...byId.values()]);
  const ids = Object.freeze([...byId.keys()]);
  return Object.freeze({
    descriptors: frozen,
    find(sourceId: string): SourceDescriptor | undefined {
      return byId.get(sourceId);
    },
    listSourceIds(): readonly string[] {
      return ids;
    },
  });
}

export const CONNECTOR_REGISTRY: ConnectorRegistry = Object.freeze([]);

export function findSourceDescriptor(sourceId: string): SourceDescriptor | undefined {
  return CONNECTOR_REGISTRY.find((entry) => entry.sourceId === sourceId);
}

export function listRegisteredSourceIds(): readonly string[] {
  return CONNECTOR_REGISTRY.map((entry) => entry.sourceId);
}
