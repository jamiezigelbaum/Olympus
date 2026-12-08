// Public entry point for @olympus/extract (lane L9: runner and audio).

export {
  EXTRACT_ERROR_CODES,
  ExtractBoundaryError,
  isExtractErrorCode,
  normalizeExtractErrorCode,
  parseFramedLine,
  resolveAllowedFile,
} from './boundary.ts';
export type { ExtractErrorCode, ResolvedAllowedFile } from './boundary.ts';
export {
  isCanonicalPreparedWav,
  isPdfBytes,
  pdfHasTextLayer,
  sanitizeImageForSee,
  stripJpegMetadata,
  stripPngMetadata,
} from './media.ts';
export type { SanitizedImage } from './media.ts';
export {
  PRE_SCREEN_ALLOWED_JOBS,
  PRE_SCREEN_SEE_INSTRUCTION,
  buildSystemdRunCommand,
  createExtractRunner,
  isTextlessMediaMime,
  normalizeMime,
  parseRunnerReplyLine,
  resolveNoNetworkSandbox,
  runPreScreenMediaModel,
  runReaderChildIfMain,
  runSandboxedChild,
  toRecordExtractResultInput,
  validateExtractInput,
} from './runner.ts';
export type {
  ExtractRunner,
  ExtractRunnerOptions,
  PreScreenMediaCall,
  PreScreenMediaJob,
  PreScreenMediaOutput,
  ReaderContext,
  ReaderFn,
  ReaderHandler,
  RegisteredReader,
  SandboxBackend,
  SandboxCommand,
  SandboxProbe,
  SandboxResolution,
  SandboxedChildOptions,
  SandboxedChildResult,
  SystemdBinaries,
} from './runner.ts';
export {
  AUDIO_MIME_TYPES,
  buildWavBuffer,
  createAudioExtractor,
  parseSilenceDetectOutput,
  parseWavHeader,
  planAudioChunks,
} from './audio.ts';
export type {
  AudioChunkPlan,
  AudioExtractorOptions,
  AudioProgress,
  SilenceInterval,
  WavInfo,
} from './audio.ts';
