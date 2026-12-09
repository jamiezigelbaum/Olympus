// Fixture callers supply v1 column values. The shared DDL supplies constraints and defaults.
export type FixtureTables = {
  store:
    | 'sync_runs'
    | 'items'
    | 'chunks'
    | 'embedding_models'
    | 'chunk_embeddings'
    | 'chunk_vector_digest'
    | 'media_judgments';
  ledger: 'tier_items' | 'tier_copies' | 'tier_overrides' | 'tier_write_intents';
  sniffer: 'sniffer_verdicts' | 'chunk_window_verdicts';
  secrets: 'secret_locations';
  extraction: 'extraction_jobs' | 'extraction_artifacts';
  people:
    | 'people_meta'
    | 'people_persons'
    | 'people_identities'
    | 'people_contact_cards'
    | 'people_corrections';
  xReconcile: 'x_reconcile_completed_snapshots' | 'x_reconcile_completed_folders';
};
export type FixtureSchema = keyof FixtureTables;
export type FixtureRow = Readonly<Record<string, string | number | null | Uint8Array>>;
export type FixtureRows<S extends FixtureSchema> = Partial<
  Record<FixtureTables[S], readonly FixtureRow[]>
>;
