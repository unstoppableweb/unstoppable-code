import 'server-only';
import { CORE_INTEGRATION_CREDENTIAL_INSTRUCTIONS as D } from '@canopy/protocol/canopy-core';
import { keyedHashHex } from '@/lib/crypto/envelope-encryption';
import { cloudPipelineRunsEnabled } from '@/lib/web-core/cloud-pipeline-flag';
import {
  PRISMA_CLOUD_INTEGRATION_CREDENTIAL_STORE,
  saveCloudIntegrationCredential,
  type CloudIntegrationCredentialStore,
} from '@/lib/web-core/cloud-integration-credentials';
import { withTransactionalIdempotency } from '@/lib/web-core/idempotency';
import type { WebCoreSession } from '@/lib/web-core/connections';
import {
  defineWebCoreOperation,
  refuse,
  WEB_CORE_KEYED_META,
} from '@/lib/web-core/operations';

function unavailable(): never {
  throw refuse(
    'capability_unavailable',
    'Local credential storage is not served by this core.',
  );
}

function storageUnavailable(cause: unknown): never {
  throw refuse(
    'unavailable',
    "Your Linear key can't be saved right now. Try again.",
    {
      code: 'core.integration.credential.storageUnavailable',
      retry: { kind: 'same_idempotency_key', delayMs: 1000 },
      cause,
    },
  );
}

/**
 * The Linear API key for cloud runs (CAN-6215) is the only credential this
 * core stores, and only while cloud pipeline runs are on for the caller:
 * GitHub tokens stay local, and nothing changes while the flag is off.
 */
async function servesCredential(
  session: WebCoreSession,
  credentialKind: string,
): Promise<boolean> {
  return (
    credentialKind === 'linear.apiToken' &&
    (await cloudPipelineRunsEnabled(session))
  );
}

/** Injectable for tests. */
export const CLOUD_INTEGRATION_CREDENTIAL_DEPS: {
  store: CloudIntegrationCredentialStore;
} = { store: PRISMA_CLOUD_INTEGRATION_CREDENTIAL_STORE };

const SET = D['core.integration.credential.set'];

const MASTER_KEY_ENV = /^SECRET_ENCRYPTION_KEY_V(\d+)$/;

/**
 * The master key version a set receipt's MAC uses: the oldest configured
 * one. Rotating adds a newer version and leaves the oldest in place until
 * its data is re-encrypted, long after a receipt's 24 hours, so a retry
 * across a rotation digests the same MAC and replays instead of being
 * refused as a reused key.
 */
export function receiptKeyVersion(
  env: Record<string, string | undefined> = process.env,
): string {
  const versions = Object.keys(env)
    .flatMap((name) => {
      const match = MASTER_KEY_ENV.exec(name);
      return match && env[name]?.trim() ? [Number(match[1])] : [];
    })
    .filter((version) => Number.isInteger(version) && version >= 1);
  if (versions.length === 0) throw new Error('No secret encryption key.');
  return `v${String(Math.min(...versions))}`;
}

export const WEB_CORE_INTEGRATION_CREDENTIAL_OPERATIONS = {
  'core.integration.credential.set': defineWebCoreOperation(
    'core.integration.credential.set',
    { ...SET, params: SET.params.extend(WEB_CORE_KEYED_META) },
    async ({ session, params }) => {
      // Create-if-absent is the daemon's GitHub PAT seed; this store only replaces.
      if (
        params.ifAbsent ||
        !(await servesCredential(session, params.credentialKind))
      )
        unavailable();
      // The receipt digests a keyed MAC of the key, never the key or a plain
      // hash of it (CAN-4411).
      let receiptSecret: string;
      try {
        receiptSecret = keyedHashHex(
          params.secret,
          'cloud-integration-credential.receipt',
          process.env,
          receiptKeyVersion(),
        );
      } catch (error) {
        storageUnavailable(error);
      }
      // The write commits with its receipt, so a same-key retry never writes
      // again over a later clear or replace.
      return withTransactionalIdempotency(
        session,
        { name: 'core.integration.credential.set', result: SET.result },
        params._meta.idempotencyKey,
        { credentialKind: params.credentialKind, secret: receiptSecret },
        async (tx) => {
          try {
            await saveCloudIntegrationCredential(
              CLOUD_INTEGRATION_CREDENTIAL_DEPS.store,
              session.user.externalId,
              'linear.apiToken',
              params.secret,
              tx,
            );
          } catch (error) {
            storageUnavailable(error);
          }
          return { credentialKind: params.credentialKind, configured: true };
        },
      );
    },
    cloudPipelineRunsEnabled,
  ),
  'core.integration.credential.clear': defineWebCoreOperation(
    'core.integration.credential.clear',
    D['core.integration.credential.clear'],
    async ({ session, params }) => {
      if (!(await servesCredential(session, params.credentialKind)))
        unavailable();
      try {
        await CLOUD_INTEGRATION_CREDENTIAL_DEPS.store.clear(
          session.user.externalId,
          'linear.apiToken',
        );
      } catch (error) {
        throw refuse(
          'unavailable',
          "Your Linear key can't be removed right now. Try again.",
          {
            code: 'core.integration.credential.storageUnavailable',
            retry: { kind: 'same_request', delayMs: 1000 },
            cause: error,
          },
        );
      }
      return { credentialKind: params.credentialKind, configured: false };
    },
    cloudPipelineRunsEnabled,
  ),
};
