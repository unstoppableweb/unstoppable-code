import { serverOnlyVariation } from './server';
import { SERVER_ONLY_FEATURE_FLAGS } from './server-only';

const LEDGER_INGEST_FLAG = SERVER_ONLY_FEATURE_FLAGS.ledgerIngestEnabled;

/**
 * Kill switch for Ledger scope registration and push (LD09). Off, both answer
 * 503 with a retry directive and acknowledge nothing, so desktops keep their
 * outboxes; mirror reads continue. Evaluated with a stable service context:
 * it switches ingest off for everyone, not a per-user rollout.
 */
export async function isLedgerIngestEnabled(): Promise<boolean> {
  return serverOnlyVariation(LEDGER_INGEST_FLAG.key, {
    kind: 'user',
    key: 'ledger-ingest',
    anonymous: true,
  });
}
