import type { SurfaceTokenRecord } from '../../src/contracts/surface-client.ts';
import { epoch } from '../queue/fixture.ts';

export const token: SurfaceTokenRecord = {
  id: 'fixture-ingest-token',
  surface: 'cli',
  label: 'Fixture ingest',
  is_secure_model_agent: false,
  may_vouch_owner_turn: false,
  approval_channels: [],
  created_at: epoch,
  revoked_at: null,
};
