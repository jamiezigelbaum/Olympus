// Pushed-batch ingest contract for `/v1/ingest` (Plan 11.8, 11.10, R31, L0 Amendment 21).
// Interfaces only.

import type { SurfaceTokenRecord } from './surface-client.ts';

/** Envelope identifying the target account, source, and part for a pushed ingest batch. */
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
  readonly errors?: readonly IngestItemError[];
}

/** Seam for pushed batches on `/v1/ingest`. The engine checks the envelope and size, then hands the batch here. */
export interface IngestHandler {
  /** The batch arrives unchecked; the handler's first step is the connector spine's one batch validator. */
  ingest(
    envelope: IngestEnvelope,
    batch: unknown,
    token: SurfaceTokenRecord,
  ): Promise<IngestResponse>;
}
