/**
 * Strict per-test output schemas (Rule 2: results are numbers by construction).
 *
 * Every string accepted anywhere in a result JSON MUST come from an explicit
 * fixed enum defined here and MUST be <= 40 characters. Every object key MUST
 * be declared in the schema (or match a fixed key enum) and be <= 40 characters.
 */

export const MAX_STRING_LEN = 40;

export type SchemaNode =
  | { kind: 'number'; nullable?: boolean }
  | { kind: 'integer'; nullable?: boolean }
  | { kind: 'boolean'; nullable?: boolean }
  | { kind: 'null' }
  | { kind: 'enum'; values: readonly string[]; nullable?: boolean }
  | { kind: 'array'; item: SchemaNode; maxItems?: number }
  | { kind: 'object'; properties: Record<string, SchemaNode>; optional?: readonly string[]; nullable?: boolean }
  | { kind: 'record'; keyEnum: readonly string[]; value: SchemaNode; nullable?: boolean };

export const TEST_IDS = [
  'generate',
  '1a',
  '1a-prep',
  '1b',
  '2a',
  '2a-readers',
  '2a-layout',
  '2b',
  '4',
  '7',
  '8',
  '11',
  '11-writers',
  '2b-kill9',
  '12',
] as const;

export type TestId = (typeof TEST_IDS)[number];

export const PLATFORMS = ['linux', 'darwin'] as const;
export const ARCHES = ['x64', 'arm64'] as const;

export const SOURCE_IDS = [
  'telegram.messages',
  'whatsapp.personal.messages',
  'gmail.email',
  'dropbox.files',
  'google_drive.docs',
  'local.files',
  'x.bookmarks',
  'archive.imports',
  'readwise.library',
  'evernote.notes',
  'reflect.notes',
  'roam.notes',
  'unknown',
] as const;

export const STATUS_CODES = [
  'ok',
  'partial',
  'skipped',
  'not_available',
  'does_not_fit',
  'runtime_missing',
  'model_missing',
  'failed',
] as const;

export const ERROR_CODES = [
  'none',
  'io_error',
  'sqlite_open_failed',
  'sqlite_query_failed',
  'sqlite_corrupt',
  'sqlite_busy',
  'helper_spawn_failed',
  'helper_protocol_error',
  'helper_timeout',
  'no_official_runtime',
  'model_missing',
  'runtime_missing',
  'extension_load_failed',
  'postgres_unavailable',
  'reader_unavailable',
  'reader_failed',
  'reader_timeout',
  'unsupported_format',
  'file_missing',
  'file_too_large',
  'empty_output',
  'oom_killed',
  'insufficient_memory',
  'validation_failed',
  'unexpected_error',
] as const;

export const SCRIPT_FILE_IDS = [
  'run.sh',
  'generate.ts',
  'lib/validate.ts',
  'lib/result-writer.ts',
  'lib/v1-sql.ts',
  'lib/v1-discover.ts',
  'lib/litert-stdio-helper.ts',
  'tests/test-1a.ts',
  'tests/test-1a-prep.ts',
  'tests/test-1a-node.mjs',
  'tests/test-1b.ts',
  'tests/test-1b-node.mjs',
  'tests/test-2a.ts',
  'tests/test-2a-sqlitevec-node.mjs',
  'tests/test-2a-readers.ts',
  'tests/test-2a-readers-worker.ts',
  'tests/test-2a-layout.ts',
  'tests/test-2b.ts',
  'tests/test-2b-driver-bun.ts',
  'tests/test-2b-driver-node.mjs',
  'tests/test-4.ts',
  'tests/test-7.ts',
  'tests/test-8.ts',
  'tests/test-11.ts',
  'tests/test-11-writers.ts',
  'tests/test-2b-kill9.ts',
  'tests/test-11-node.mjs',
] as const;

export const DATA_MODES = ['real', 'synthetic'] as const;
export const MODEL_MODES = ['real_litert', 'real_llama', 'real_python', 'synthetic_stub', 'none'] as const;
export const DEVICE_KINDS = ['cpu', 'gpu', 'metal', 'unknown'] as const;

export const ARM_1A = ['bun_litert_helper', 'node_bun_helper', 'node_native_runtime'] as const;
export const ITEM_KINDS_1A = ['short_chat', 'mail', 'long_doc', 'non_english', 'text_other', 'photo'] as const;

export const ARM_1B = ['bun_threads', 'bun_processes', 'node_threads', 'node_processes'] as const;

export const SCALE_2A = ['1x', '3x'] as const;
export const FILTER_2A = ['0.1pct', '1pct', '10pct', '100pct'] as const;
export const ARM_2A = [
  'engine_f32',
  'engine_int8',
  'engine_binary_rescore',
  'engine_mrl256_rescore',
  'sqlite_vec_filtered',
  'pgvector_exact',
  'pgvector_hnsw',
  'pgvector_hnsw_iterative',
] as const;

export const ARM_2AR = [
  'engine_f32',
  'engine_f32_mmap',
  'engine_int8',
  'engine_binary_rescore',
  'engine_mrl256_rescore',
  'sqlite_vec',
  'pgvector_exact',
  'pgvector_hnsw',
] as const;
export const ARM_2AL = ['flat_file', 'rows_4k', 'rows_16k', 'two_pass_4k', 'two_pass_16k'] as const;
export const MODE_2AR = ['one_reader', 'four_shared', 'four_private'] as const;
export const MECHANISM_2AR = ['shared_buffer_atomics', 'file_mmap_atomics', 'sqlite_wal_next_read', 'postgres_commit'] as const;

export const ARM_2B = ['bun_sqlite', 'node_better_sqlite3', 'postgres_pgvector'] as const;
export const CASE_2B = [
  'kill_9_mid_write',
  'cold_start',
  'wal_growth_60s_reader',
  'delete_largest_account',
  'memory_capped_run',
] as const;

export const FILE_FORMATS_8 = ['scan_pdf', 'text_pdf', 'docx', 'xlsx', 'pages', 'keynote', 'eml'] as const;
export const READERS_8 = [
  'xberg',
  'pdftotext',
  'unpdf',
  'pure_ts_pdf',
  'tesseract',
  'macos_vision',
  'mammoth',
  'pure_ts_docx',
  'exceljs',
  'pure_ts_xlsx',
  'postal_mime',
  'iwork_preview_pdf',
  'iwork_index_xml',
  'iwork_iwa_fragments',
] as const;
export const LICENSES_8 = [
  'MIT',
  'MIT-0',
  'Apache-2.0',
  'BSD-2-Clause',
  'GPL-2.0-or-later',
  'OS-builtin',
  'unknown',
] as const;

export const VARIANTS_1AP = [
  'base',
  'device_cpu',
  'cpu_threads_4',
  'max_tokens_512',
  'max_tokens_1024',
  'max_tokens_8192',
  'no_doc_prefix',
  'title_newline',
  'no_meta_header',
  'no_context_line',
  'no_modified_line',
  'image_only',
  'text_only',
  'vision_tokens_70',
] as const;

export const ARM_11 = ['bun_sqlite', 'node_better_sqlite3'] as const;
// 11-writers: the busy_timeout arms (other connections) and the engine-queue arms (one writer).
export const ARM_11W = [...ARM_11, 'bun_sqlite_engine_queue', 'node_better_sqlite3_engine_queue'] as const;
export const MERGE_MODES_7 = ['rrf', 'lexical_only'] as const;
export const LEXICAL_INDEX_7 = ['store_fts', 'temp_fts', 'none'] as const;

const num: SchemaNode = { kind: 'number' };
const numOrNull: SchemaNode = { kind: 'number', nullable: true };
const int: SchemaNode = { kind: 'integer' };
const intOrNull: SchemaNode = { kind: 'integer', nullable: true };
const bool: SchemaNode = { kind: 'boolean' };

const errorRefSchema: SchemaNode = {
  kind: 'object',
  properties: {
    code: { kind: 'enum', values: ERROR_CODES },
    file_id: { kind: 'enum', values: SCRIPT_FILE_IDS },
    line: int,
  },
};

const baseHeaderProps: Record<string, SchemaNode> = {
  test_id: { kind: 'enum', values: TEST_IDS },
  status: { kind: 'enum', values: STATUS_CODES },
  data_mode: { kind: 'enum', values: DATA_MODES },
  platform: { kind: 'enum', values: PLATFORMS },
  arch: { kind: 'enum', values: ARCHES },
  seed: int,
  elapsed_ms: num,
  errors: { kind: 'array', item: errorRefSchema, maxItems: 50 },
};

export const TEST_SCHEMAS: Record<TestId, SchemaNode> = {
  generate: {
    kind: 'object',
    properties: {
      ...baseHeaderProps,
      sources_created: int,
      items_created: int,
      chunks_created: int,
      vectors_created: int,
      photos_created: int,
      fixture_files_created: int,
      per_source_items: { kind: 'record', keyEnum: SOURCE_IDS, value: int },
    },
  },

  '1a': {
    kind: 'object',
    properties: {
      ...baseHeaderProps,
      model_mode: { kind: 'enum', values: MODEL_MODES },
      vector_dim: int,
      sampled_texts: int,
      sampled_photos: int,
      sampled_non_english: int,
      arms: {
        kind: 'array',
        item: {
          kind: 'object',
          properties: {
            arm: { kind: 'enum', values: ARM_1A },
            status: { kind: 'enum', values: STATUS_CODES },
            reason_code: { kind: 'enum', values: ERROR_CODES },
            device: { kind: 'enum', values: DEVICE_KINDS },
            vision_enabled: bool,
            load_ms: numOrNull,
            text_count: int,
            photo_count: int,
            text_ms_per_item: numOrNull,
            photo_ms_per_item: numOrNull,
            items_per_sec: numOrNull,
            peak_rss_mb: numOrNull,
            text_cosine_min: numOrNull,
            text_cosine_p50: numOrNull,
            text_cosine_max: numOrNull,
            photo_cosine_min: numOrNull,
            photo_cosine_p50: numOrNull,
            photo_cosine_max: numOrNull,
            samples: {
              kind: 'array',
              item: {
                kind: 'object',
                properties: {
                  index: int,
                  item_kind: { kind: 'enum', values: ITEM_KINDS_1A },
                  source: { kind: 'enum', values: SOURCE_IDS },
                  char_len: int,
                  cosine: numOrNull,
                  embed_ms: numOrNull,
                  error_code: { kind: 'enum', values: ERROR_CODES },
                },
              },
            },
          },
        },
      },
    },
  },

  '1b': {
    kind: 'object',
    properties: {
      ...baseHeaderProps,
      configured_duration_sec: int,
      worker_count: int,
      initial_rows: int,
      arms: {
        kind: 'array',
        item: {
          kind: 'object',
          properties: {
            arm: { kind: 'enum', values: ARM_1B },
            status: { kind: 'enum', values: STATUS_CODES },
            reason_code: { kind: 'enum', values: ERROR_CODES },
            actual_duration_sec: num,
            total_reads: int,
            total_writes: int,
            conn_open_close_count: int,
            corrupt_reads: int,
            lost_replies: int,
            crashes: int,
            stalls: int,
            rss_start_mb: num,
            rss_end_mb: num,
            rss_peak_mb: num,
            rss_growth_mb_per_hr: num,
            read_p95_ms: num,
            write_p95_ms: num,
          },
        },
      },
    },
  },

  '2a': {
    kind: 'object',
    properties: {
      ...baseHeaderProps,
      base_vector_count: int,
      scaled_vector_count: int,
      vector_dim: int,
      query_count: int,
      results: {
        kind: 'array',
        item: {
          kind: 'object',
          properties: {
            scale: { kind: 'enum', values: SCALE_2A },
            arm: { kind: 'enum', values: ARM_2A },
            filter: { kind: 'enum', values: FILTER_2A },
            status: { kind: 'enum', values: STATUS_CODES },
            reason_code: { kind: 'enum', values: ERROR_CODES },
            candidate_count: int,
            query_count: int,
            recall_at_20_mean: numOrNull,
            recall_at_20_min: numOrNull,
            p50_ms: numOrNull,
            p95_ms: numOrNull,
            p99_ms: numOrNull,
            rss_mb: numOrNull,
            index_bytes: intOrNull,
            needed_gb: numOrNull,
          },
          optional: ['needed_gb'],
        },
      },
    },
  },

  '2a-layout': {
    kind: 'object',
    properties: {
      ...baseHeaderProps,
      vector_count: int,
      vector_dim: int,
      query_count: int,
      page_rows: int,
      shortlist: int,
      mem_cap_mb: intOrNull,
      build_1x_ms: num,
      build_3x_ms: numOrNull,
      max_chunks_per_item: intOrNull,
      max_item_text_bytes: intOrNull,
      results: {
        kind: 'array',
        maxItems: 64,
        item: {
          kind: 'object',
          properties: {
            scale: { kind: 'enum', values: SCALE_2A },
            arm: { kind: 'enum', values: ARM_2AL },
            filter: { kind: 'enum', values: FILTER_2A },
            status: { kind: 'enum', values: STATUS_CODES },
            reason_code: { kind: 'enum', values: ERROR_CODES },
            candidate_count: int,
            query_count: int,
            capped: bool,
            cold_trials: int,
            cold_p50_ms: numOrNull,
            cold_max_ms: numOrNull,
            warm_p50_ms: numOrNull,
            warm_p95_ms: numOrNull,
            warm_max_ms: numOrNull,
            recall_at_20_mean: numOrNull,
            recall_at_20_min: numOrNull,
            rss_mb: numOrNull,
            store_bytes: int,
          },
        },
      },
    },
  },

  '2a-readers': {
    kind: 'object',
    properties: {
      ...baseHeaderProps,
      vector_count: int,
      vector_dim: int,
      query_count: int,
      reader_threads: int,
      fresh_trials: int,
      available_gb_at_start: num,
      sharing: {
        kind: 'array',
        maxItems: 64,
        item: {
          kind: 'object',
          properties: {
            arm: { kind: 'enum', values: ARM_2AR },
            mode: { kind: 'enum', values: MODE_2AR },
            status: { kind: 'enum', values: STATUS_CODES },
            reason_code: { kind: 'enum', values: ERROR_CODES },
            threads: int,
            query_count: int,
            index_bytes: intOrNull,
            load_ms: numOrNull,
            baseline_rss_mb: numOrNull,
            rss_mb: numOrNull,
            pss_mb: numOrNull,
            server_rss_mb: numOrNull,
            p50_ms: numOrNull,
            p95_ms: numOrNull,
            p99_ms: numOrNull,
            results_match_single: { kind: 'boolean', nullable: true },
            needed_gb: numOrNull,
          },
        },
      },
      freshness: {
        kind: 'array',
        maxItems: 16,
        item: {
          kind: 'object',
          properties: {
            arm: { kind: 'enum', values: ARM_2AR },
            status: { kind: 'enum', values: STATUS_CODES },
            reason_code: { kind: 'enum', values: ERROR_CODES },
            mechanism: { kind: 'enum', values: MECHANISM_2AR },
            seen_without_reopen: { kind: 'boolean', nullable: true },
            trials: int,
            readers: int,
            missed: int,
            fresh_p50_ms: numOrNull,
            fresh_p95_ms: numOrNull,
            fresh_max_ms: numOrNull,
            scan_p50_ms: numOrNull,
          },
        },
      },
      answers: {
        kind: 'array',
        maxItems: 16,
        item: {
          kind: 'object',
          properties: {
            arm: { kind: 'enum', values: ARM_2AR },
            one_copy_serves_four: { kind: 'boolean', nullable: true },
            fresh_without_reopen: { kind: 'boolean', nullable: true },
          },
        },
      },
    },
  },

  '2b': {
    kind: 'object',
    optional: ['target_names_only'],
    properties: {
      ...baseHeaderProps,
      target_items: int,
      target_names_only: int,
      target_chunks: int,
      reader_hold_sec: int,
      arms: {
        kind: 'array',
        item: {
          kind: 'object',
          properties: {
            arm: { kind: 'enum', values: ARM_2B },
            status: { kind: 'enum', values: STATUS_CODES },
            reason_code: { kind: 'enum', values: ERROR_CODES },
            seed_ms: numOrNull,
            kill_9_mid_write: {
              kind: 'object',
              nullable: true,
              properties: {
                status: { kind: 'enum', values: STATUS_CODES },
                acked_writes: int,
                recovered_writes: int,
                lost_acked_writes: int,
                integrity_ok: bool,
                recovery_ms: num,
              },
            },
            cold_start: {
              kind: 'object',
              nullable: true,
              properties: {
                status: { kind: 'enum', values: STATUS_CODES },
                open_ms: num,
                first_list_ms: num,
                first_search_ms: num,
                rss_mb: num,
              },
            },
            wal_growth_60s_reader: {
              kind: 'object',
              nullable: true,
              properties: {
                status: { kind: 'enum', values: STATUS_CODES },
                hold_sec: num,
                writes_during_hold: int,
                wal_bytes_start: int,
                wal_bytes_peak: int,
                wal_bytes_after_checkpoint: int,
                reader_errors: int,
              },
            },
            delete_largest_account: {
              kind: 'object',
              nullable: true,
              properties: {
                status: { kind: 'enum', values: STATUS_CODES },
                deleted_items: int,
                deleted_chunks: int,
                delete_ms: num,
                wal_bytes_peak: int,
                checkpoint_ms: num,
                orphan_chunks_after: int,
              },
            },
            memory_capped_run: {
              kind: 'object',
              nullable: true,
              properties: {
                status: { kind: 'enum', values: STATUS_CODES },
                cap_mb: int,
                cap_enforced: bool,
                oom_killed: bool,
                peak_rss_mb: num,
                read_p95_ms: num,
                write_p95_ms: num,
              },
            },
          },
        },
      },
    },
  },

  '4': {
    kind: 'object',
    properties: {
      ...baseHeaderProps,
      excerpt_threshold_chars: int,
      owner_rules_loaded: int,
      sources: {
        kind: 'array',
        item: {
          kind: 'object',
          properties: {
            source: { kind: 'enum', values: SOURCE_IDS },
            total_active_items: int,
            secrets: int,
            held_or_pending: int,
            private_settled: int,
            lowest_manual_override: int,
            lowest_owner_rule: int,
            lowest_no_text_or_names_only: int,
            lowest_short_lte_1200: int,
            lowest_long_all_windows_verdicted: int,
            lowest_long_missing_window_verdict: int,
            partition_sum_matches: bool,
            target_total_raw_chars: int,
            target_total_norm_chars: int,
            target_missing_windows_1200: int,
            target_windows_2000: int,
            target_windows_4000: int,
          },
        },
      },
      totals: {
        kind: 'object',
        properties: {
          total_active_items: int,
          secrets: int,
          held_or_pending: int,
          private_settled: int,
          lowest_manual_override: int,
          lowest_owner_rule: int,
          lowest_no_text_or_names_only: int,
          lowest_short_lte_1200: int,
          lowest_long_all_windows_verdicted: int,
          lowest_long_missing_window_verdict: int,
          partition_sum_matches: bool,
          target_total_raw_chars: int,
          target_total_norm_chars: int,
          target_missing_windows_1200: int,
          target_windows_2000: int,
          target_windows_4000: int,
        },
      },
    },
  },

  '7': {
    kind: 'object',
    properties: {
      ...baseHeaderProps,
      model_mode: { kind: 'enum', values: MODEL_MODES },
      device: { kind: 'enum', values: DEVICE_KINDS },
      rounds: int,
      passage_count: int,
      passage_len_min: int,
      passage_len_p50: int,
      passage_len_p95: int,
      passage_len_max: int,
      passage_total_chars: int,
      load_ms: numOrNull,
      n50_p50_ms: numOrNull,
      n50_p95_ms: numOrNull,
      n50_ms_per_doc: numOrNull,
      n100_p50_ms: numOrNull,
      n100_p95_ms: numOrNull,
      n100_ms_per_doc: numOrNull,
      n20_p50_ms: numOrNull,
      n20_p95_ms: numOrNull,
      n20_ms_per_doc: numOrNull,
      n50_cut_p50_ms: numOrNull,
      n50_cut_p95_ms: numOrNull,
      n50_cut_ms_per_doc: numOrNull,
      cut_chars: int,
      n50_cut_total_chars: int,
      top10_merge_mode: { kind: 'enum', values: MERGE_MODES_7 },
      top10_lexical_index: { kind: 'enum', values: LEXICAL_INDEX_7 },
      top10_candidates: int,
      top10_queries_planned: int,
      top10_queries_run: int,
      top10_queries_skipped: int,
      top10_queries_changed: int,
      top10_items_swapped_mean: numOrNull,
      top10_items_swapped_max: intOrNull,
      top10_first_changed: int,
      top10_rerank_p50_ms: numOrNull,
      peak_rss_mb: numOrNull,
      reason_code: { kind: 'enum', values: ERROR_CODES },
      server_ctx_size: numOrNull,
      server_batch: numOrNull,
      server_ubatch: numOrNull,
      call_timeout_s: numOrNull,
      calls_done: numOrNull,
    },
  },

  '8': {
    kind: 'object',
    properties: {
      ...baseHeaderProps,
      sampled_files: int,
      format_counts: { kind: 'record', keyEnum: FILE_FORMATS_8, value: int },
      benchmarks: {
        kind: 'array',
        item: {
          kind: 'object',
          properties: {
            format: { kind: 'enum', values: FILE_FORMATS_8 },
            reader: { kind: 'enum', values: READERS_8 },
            status: { kind: 'enum', values: STATUS_CODES },
            sample_count: int,
            success_count: int,
            failure_count: int,
            failures_by_code: { kind: 'record', keyEnum: ERROR_CODES, value: int },
            length_ratio_p50: numOrNull,
            length_ratio_min: numOrNull,
            shared_word_rate_p50: numOrNull,
            shared_word_rate_min: numOrNull,
            ms_p50: numOrNull,
            ms_p95: numOrNull,
            peak_rss_mb: numOrNull,
          },
        },
      },
      iwork_inventory: {
        kind: 'object',
        properties: {
          pages_total: int,
          pages_with_pdf_preview: int,
          pages_with_index_xml: int,
          pages_with_either: int,
          pages_with_iwa_only: int,
          pages_unreadable: int,
          pages_preview_or_xml_share: numOrNull,
          keynote_total: int,
          keynote_with_pdf_preview: int,
          keynote_with_index_xml: int,
          keynote_with_either: int,
          keynote_with_iwa_only: int,
          keynote_unreadable: int,
          keynote_preview_or_xml_share: numOrNull,
        },
      },
      licenses: {
        kind: 'array',
        item: {
          kind: 'object',
          properties: {
            reader: { kind: 'enum', values: READERS_8 },
            license: { kind: 'enum', values: LICENSES_8 },
            mit_compatible: bool,
          },
        },
      },
    },
  },

  '11': {
    kind: 'object',
    properties: {
      ...baseHeaderProps,
      total_items: int,
      raise_count: int,
      reader_count: int,
      arms: {
        kind: 'array',
        item: {
          kind: 'object',
          properties: {
            arm: { kind: 'enum', values: ARM_11 },
            status: { kind: 'enum', values: STATUS_CODES },
            reason_code: { kind: 'enum', values: ERROR_CODES },
            tx_ms: numOrNull,
            rows_updated: int,
            reader_baseline_list_p95_ms: numOrNull,
            reader_baseline_fts_p95_ms: numOrNull,
            reader_during_tx_list_p95_ms: numOrNull,
            reader_during_tx_fts_p95_ms: numOrNull,
            reader_during_tx_max_ms: numOrNull,
            reader_queries_during_tx: int,
            reader_busy_errors: int,
            wal_bytes_before: int,
            wal_bytes_after: int,
            wal_growth_bytes: int,
            rss_peak_mb: numOrNull,
          },
        },
      },
    },
  },

  '1a-prep': {
    kind: 'object',
    properties: {
      ...baseHeaderProps,
      model_mode: { kind: 'enum', values: MODEL_MODES },
      vector_dim: int,
      sampled_texts: int,
      sampled_photos: int,
      planted_variant: { kind: 'enum', values: VARIANTS_1AP, nullable: true },
      planted_found: { kind: 'boolean', nullable: true },
      explained_cos_threshold: num,
      photos_explained_by_device: { kind: 'boolean', nullable: true },
      texts_explained_by_device_or_8192: { kind: 'boolean', nullable: true },
      stopped_early: bool,
      variants_not_run: int,
      items: {
        kind: 'array',
        maxItems: 64,
        item: {
          kind: 'object',
          properties: {
            index: int,
            item_kind: { kind: 'enum', values: ITEM_KINDS_1A },
            source: { kind: 'enum', values: SOURCE_IDS },
            char_len: int,
            base_input_hash_match: { kind: 'boolean', nullable: true },
            photo_bytes_match: { kind: 'boolean', nullable: true },
            best_variant: { kind: 'enum', values: VARIANTS_1AP, nullable: true },
            best_cosine: numOrNull,
          },
        },
      },
      variants: {
        kind: 'array',
        maxItems: 64,
        item: {
          kind: 'object',
          properties: {
            variant: { kind: 'enum', values: VARIANTS_1AP },
            applies_to: { kind: 'enum', values: ['text', 'photo', 'both'] },
            status: { kind: 'enum', values: STATUS_CODES },
            device: { kind: 'enum', values: DEVICE_KINDS },
            item_count: int,
            cosine_min: numOrNull,
            cosine_p50: numOrNull,
            cosine_max: numOrNull,
          },
        },
      },
      cells: {
        kind: 'array',
        maxItems: 1024,
        item: {
          kind: 'object',
          properties: {
            index: int,
            variant: { kind: 'enum', values: VARIANTS_1AP },
            cosine: numOrNull,
            input_hash_match: { kind: 'boolean', nullable: true },
          },
        },
      },
    },
  },

  '11-writers': {
    kind: 'object',
    properties: {
      ...baseHeaderProps,
      total_items: int,
      raise_count: int,
      ordinary_writers: int,
      busy_timeout_ms: int,
      stagger_ms: num,
      arms: {
        kind: 'array',
        item: {
          kind: 'object',
          properties: {
            arm: { kind: 'enum', values: ARM_11W },
            status: { kind: 'enum', values: STATUS_CODES },
            reason_code: { kind: 'enum', values: ERROR_CODES },
            tx_ms: numOrNull,
            rows_updated: int,
            writes_total: int,
            writes_ok: int,
            writes_failed: int,
            writes_busy: int,
            writes_arrived_during_tx: int,
            ordinary_wait_p50_ms: numOrNull,
            ordinary_wait_max_ms: numOrNull,
            approval_ok: bool,
            approval_wait_ms: numOrNull,
            longest_wait_ms: numOrNull,
          },
        },
      },
    },
  },

  '2b-kill9': {
    kind: 'object',
    properties: {
      ...baseHeaderProps,
      total_items: int,
      names_only_items: int,
      chunks: int,
      vectors_in_store: int,
      arms: {
        kind: 'array',
        item: {
          kind: 'object',
          properties: {
            arm: { kind: 'enum', values: ARM_11 },
            status: { kind: 'enum', values: STATUS_CODES },
            reason_code: { kind: 'enum', values: ERROR_CODES },
            acked_writes: int,
            wal_bytes_after_kill: int,
            process_start_ms: numOrNull,
            open_ms: numOrNull,
            first_list_ms: numOrNull,
            first_read_ms: numOrNull,
            first_search_ms: numOrNull,
            load_vectors_ms: numOrNull,
            recovered_writes: int,
            lost_acked_writes: int,
            integrity_ok: bool,
            wal_bytes_after_open: int,
          },
        },
      },
    },
  },

  '12': {
    kind: 'object',
    properties: {
      ...baseHeaderProps,
      relay_tests_ok: bool,
      relay_typecheck_ok: bool,
      reviewer_check_dry_run_ok: bool,
      bridge_build_ok: bool,
      approved_untouched: bool,
    },
  },
};
