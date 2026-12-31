import { serverOnlyVariation } from './server';
import { SERVER_ONLY_FEATURE_FLAGS } from './server-only';

const LEDGER_INGEST_FLAG = SERVER_ONLY_FEATURE_FLAGS.ledgerIngestEnabled;

export async function isLedgerIngestEnabled(): Promise<boolean> {
  return serverOnlyVariation(LEDGER_INGEST_FLAG.key, {
    kind: 'user',
    key: 'ledger-ingest',
    anonymous: true,
  });
}
