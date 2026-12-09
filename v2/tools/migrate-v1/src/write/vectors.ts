// Vector carry policy (m1-embed-seam.md rule 5, L0 Amendments 45 & 47 part 1).
// Never re-embeds; stamps every piece with `makeIndexVersion(shippedSpaceId)` from memory-core.

import { makeIndexVersion, type ModelSpec } from '@olympus/memory-core';
import { embedSpaceId, loadModelsRegistry } from '@olympus/models';
import type { MigratedChunk } from '../read/index.ts';
import {
  V1_VECTOR_BACKEND,
  V1_VECTOR_DIMENSION,
  V1_VECTOR_MODEL_ID,
  V1_VECTOR_PROVIDER,
  V1_VECTOR_WEIGHTS_SHA256,
} from './v1-vector-facts.ts';

export type VectorOwedReason = 'embed_weights_changed' | 'embed_space_changed' | 'vector_owed';

export interface VectorCarryPolicy {
  readonly canCarry: boolean;
  readonly policyOwedReason: 'embed_weights_changed' | 'embed_space_changed' | null;
  readonly indexVersion: string;
  readonly embeddingModelShortName: string;
}

export type ChunkVectorDecision =
  | {
      readonly carry: true;
      readonly embedding: Uint8Array;
      readonly embeddingModel: string;
      readonly embeddingDim: number;
      readonly epoch: string | null;
    }
  | { readonly carry: false; readonly reason: VectorOwedReason };

function readDownloadSha256(spec: ModelSpec): string | null {
  const dl = spec.quirks?.download;
  if (!dl || typeof dl !== 'object' || Array.isArray(dl)) return null;
  const raw = (dl as { sha256?: unknown }).sha256;
  return typeof raw === 'string' && raw.trim() ? raw.trim().toLowerCase() : null;
}

export async function resolveVectorCarryPolicy(params: {
  readonly dataDir: string;
  readonly shippedModelsFile?: string;
  readonly modelsFile?: string;
}): Promise<VectorCarryPolicy> {
  const shippedOpts = params.shippedModelsFile ? { defaultFilePath: params.shippedModelsFile } : {};
  const shippedReg = await loadModelsRegistry(shippedOpts);
  const effectiveReg = params.modelsFile
    ? await loadModelsRegistry({ defaultFilePath: params.modelsFile })
    : await loadModelsRegistry({ ...shippedOpts, dataDir: params.dataDir });

  const shippedEntry = shippedReg.jobs.embed[0];
  const effectiveEntry = effectiveReg.jobs.embed[0];
  if (!shippedEntry) throw new Error('Shipped models.yaml must configure one embed model');

  const shippedSpace = embedSpaceId(shippedEntry);
  const weightsMatch = readDownloadSha256(shippedEntry) === V1_VECTOR_WEIGHTS_SHA256;
  const spaceMatches =
    effectiveEntry !== undefined && embedSpaceId(effectiveEntry) === shippedSpace;
  const policyOwedReason = !weightsMatch
    ? 'embed_weights_changed'
    : !spaceMatches
      ? 'embed_space_changed'
      : null;

  return {
    canCarry: policyOwedReason === null,
    policyOwedReason,
    indexVersion: makeIndexVersion(shippedSpace),
    embeddingModelShortName: shippedEntry.short_name,
  };
}

export function decideChunkVector(
  chunk: MigratedChunk,
  policy: VectorCarryPolicy,
): ChunkVectorDecision {
  if (!policy.canCarry) return { carry: false, reason: policy.policyOwedReason! };
  const expectedBytes = V1_VECTOR_DIMENSION * Float32Array.BYTES_PER_ELEMENT;
  const factsHold =
    chunk.embedding !== null &&
    chunk.embedding_current &&
    chunk.embedding_model === V1_VECTOR_MODEL_ID &&
    chunk.embedding_provider === V1_VECTOR_PROVIDER &&
    chunk.embedding_backend === V1_VECTOR_BACKEND &&
    chunk.embedding_dim === V1_VECTOR_DIMENSION &&
    chunk.embedding_stored_numbers === V1_VECTOR_DIMENSION &&
    chunk.embedding.byteLength === expectedBytes;
  if (!factsHold) return { carry: false, reason: 'vector_owed' };
  return {
    carry: true,
    embedding: chunk.embedding!,
    embeddingModel: policy.embeddingModelShortName,
    embeddingDim: V1_VECTOR_DIMENSION,
    epoch: chunk.embedding_epoch,
  };
}
