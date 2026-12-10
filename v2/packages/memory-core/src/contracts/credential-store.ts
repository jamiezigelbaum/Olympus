// CredentialStore contract (Plan 3.3, R12).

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
  listKeys(prefix?: string): Promise<readonly string[]>;
  withRefreshLock<T>(accountId: string, fn: () => Promise<T>): Promise<T>;
}
