// Typed model call error (freeze review section G; replaced by L0 export once frozen).

export type ModelCallErrorKind = 'unavailable' | 'cap_reached' | 'stalled' | 'cancelled' | 'bad_output' | 'provider_error';

export class ModelCallError extends Error {
  readonly kind: ModelCallErrorKind;
  readonly provider: string;
  readonly model_short_name: string;
  readonly retryable: boolean;

  constructor(kind: ModelCallErrorKind, provider: string, modelShortName: string, retryable: boolean, message: string, cause?: unknown) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = 'ModelCallError';
    this.kind = kind;
    this.provider = provider;
    this.model_short_name = modelShortName;
    this.retryable = retryable;
  }
}

export const isModelCallError = (err: unknown): err is ModelCallError => err instanceof ModelCallError;
export const callError = (kind: ModelCallErrorKind, provider: string, shortName: string, retryable: boolean, message: string, cause?: unknown): ModelCallError =>
  new ModelCallError(kind, provider, shortName, retryable, message, cause);
export const cancelledError = (provider: string, shortName: string, cause?: unknown): ModelCallError =>
  new ModelCallError('cancelled', provider, shortName, false, `Model call cancelled (${provider}/${shortName})`, cause);
