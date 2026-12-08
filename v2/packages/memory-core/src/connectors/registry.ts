// Connector registry: the ONE place outside v2/connectors/<id>/ where a source id may appear.
// Empty in L0; connector lanes (L6, L7, M3+) register their descriptors here.

import type { SourceDescriptor } from '../contracts/connector.ts';

export type ConnectorRegistry = readonly SourceDescriptor[];

export const CONNECTOR_REGISTRY: ConnectorRegistry = Object.freeze([]);

export function findSourceDescriptor(sourceId: string): SourceDescriptor | undefined {
  return CONNECTOR_REGISTRY.find((entry) => entry.sourceId === sourceId);
}

export function listRegisteredSourceIds(): readonly string[] {
  return CONNECTOR_REGISTRY.map((entry) => entry.sourceId);
}
