// CredentialStore contract (Plan 3.3, R12).
// Interfaces only. Implemented by lane L2 (`v2/packages/lifecycle/src/credentials.ts`).

export type OAuthProvenance = 'publisher' | 'byo';

export interface CredentialMetadata {
  readonly provenance?: OAuthProvenance;
  readonly client_id?: string;
  readonly expires_at?: number;
  readonly account_id?: string;
}

export interface CredentialRecord {
  readonly key: string;
  readonly secret: string;
  readonly updated_at: number;
  readonly metadata?: CredentialMetadata;
}

export interface CredentialStore {
  get(key: string): Promise<CredentialRecord | null>;
  set(key: string, secret: string, metadata?: CredentialMetadata): Promise<void>;
  delete(key: string): Promise<boolean>;
  /** Lists stored credential keys only; never returns secret values. */
  listKeys(prefix?: string): Promise<readonly string[]>;
  /** Serializes token refresh per account so rotated tokens persist before use (R12). */
  withRefreshLock<T>(accountId: string, fn: () => Promise<T>): Promise<T>;
}
