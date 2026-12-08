// SecretScreen contract (Plan 3.2, R7, R8, P10, freeze review section A).
// Pure, synchronous, zero-I/O scanner called inside Store's single write transaction.
// Implemented by lane L2 (`memory-core/src/secrets/`).

export interface SecretScreenInput {
  readonly title: string | null;
  readonly body_text: string | null;
  readonly metadata: Readonly<Record<string, unknown>> | null;
}

export interface SecretScreenResult {
  readonly secret_detected: boolean;
  readonly masked_title: string | null;
  readonly masked_metadata: Readonly<Record<string, unknown>> | null;
  readonly rules_version: string;
}

export interface SecretScreen {
  readonly rulesVersion: string;
  screen(input: SecretScreenInput): SecretScreenResult;
}
