// Extractor contract (Plan 4.2, R37).
// Interfaces only. Implemented by lane L9 (`v2/packages/extract/`).

export interface ExtractRequest {
  readonly item_id: string;
  readonly file_path: string;
  readonly mime_type: string;
  readonly filename?: string;
  readonly size_bytes: number;
  readonly signal?: AbortSignal;
}

export interface ExtractSection {
  readonly heading: string | null;
  readonly text: string;
  readonly start_char: number;
  readonly end_char: number;
}

export interface PreparedMediaInfo {
  readonly media_path: string;
  readonly media_sha256: string;
  readonly width: number;
  readonly height: number;
}

export type ExtractResult =
  | {
      readonly status: 'ready';
      readonly text: string;
      readonly partial: boolean;
      readonly partial_reason?: string;
      readonly sections?: readonly ExtractSection[];
      readonly model_used?: string | null;
      readonly prepared_media?: PreparedMediaInfo;
    }
  | { readonly status: 'skipped'; readonly reason: string }
  | { readonly status: 'failed'; readonly error: string; readonly retryable: boolean };

export interface Extractor {
  readonly name: string;
  readonly supportedMimeTypes: readonly string[];
  supports(mimeType: string, filename?: string): boolean;
  extract(req: ExtractRequest): Promise<ExtractResult>;
}
