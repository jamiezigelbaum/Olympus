// Pushed-batch ingest contract for `/v1/ingest` (Plan 11.8, 11.10, R31, L0 Amendment 21).

import type { SurfaceTokenRecord } from './surface-client.ts';

export interface IngestEnvelope {
  readonly account_id: string;
  readonly source: string;
  readonly part: string;
}

export interface IngestItemError {
  readonly external_id: string;
  readonly message: string;
}

export interface IngestResponse {
  readonly accepted: number;
  readonly created: number;
  readonly updated: number;
  readonly rejected: number;
  readonly filtered?: number;
  readonly errors?: readonly IngestItemError[];
}

export interface IngestHandler {
  ingest(
    envelope: IngestEnvelope,
    batch: unknown,
    token: SurfaceTokenRecord,
  ): Promise<IngestResponse>;
}
