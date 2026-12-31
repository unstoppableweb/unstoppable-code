import 'server-only';
import {
  CORE_INTEGRATION_CREDENTIAL_INSTRUCTIONS as D,
  CORE_INTEGRATION_ISSUE_TRACKER_CREDENTIAL_SAVE_INSTRUCTIONS,
  JIRA_ISSUE_TRACKER_PROVIDER_ID,
  decodeJiraConnections,
  isJiraCredentialShape,
  issueTrackerCredentialWriteOf,
} from '@canopy/protocol/canopy-core';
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

function storageUnavailable(
  cause: unknown,
  message = "Your Linear key can't be saved right now. Try again.",
): never {
  throw refuse('unavailable', message, {
    code: 'core.integration.credential.storageUnavailable',
    retry: { kind: 'same_idempotency_key', delayMs: 1000 },
    cause,
  });
}

async function servesCredential(
  session: WebCoreSession,
  credentialKind: string,
): Promise<boolean> {
  return (
    credentialKind === 'linear.apiToken' &&
    (await cloudPipelineRunsEnabled(session))
  );
}

export const CLOUD_INTEGRATION_CREDENTIAL_DEPS: {
  store: CloudIntegrationCredentialStore;
} = { store: PRISMA_CLOUD_INTEGRATION_CREDENTIAL_STORE };

const SET = D['core.integration.credential.set'];

const SAVE =
  CORE_INTEGRATION_ISSUE_TRACKER_CREDENTIAL_SAVE_INSTRUCTIONS[
    'core.integration.issueTracker.credential.save'
  ];

const MASTER_KEY_ENV = /^SECRET_ENCRYPTION_KEY_V(\d+)$/;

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

function receiptHashOf(secret: string): string {
  return keyedHashHex(
    secret,
    'cloud-integration-credential.receipt',
    process.env,
    receiptKeyVersion(),
  );
}

function holdsUsableJiraConnections(secret: string): boolean {
  const connections = decodeJiraConnections(secret);
  return (
    connections !== null &&
    connections.every((connection) => {
      const shape = isJiraCredentialShape(connection);
      return shape.email && shape.token;
    })
  );
}

async function acceptsJiraConnections(
  session: WebCoreSession,
): Promise<boolean> {
  if (!(await cloudPipelineRunsEnabled(session))) return false;
  const { isIssueTrackerChoiceEnabledForBrowserUser } =
    await import('@/lib/feature-flags/issue-tracker-choice');
  return isIssueTrackerChoiceEnabledForBrowserUser(session.user);
}

export const WEB_CORE_INTEGRATION_CREDENTIAL_OPERATIONS = {
  'core.integration.credential.set': defineWebCoreOperation(
    'core.integration.credential.set',
    { ...SET, params: SET.params.extend(WEB_CORE_KEYED_META) },
    async ({ session, params }) => {
      if (
        params.ifAbsent ||
        !(await servesCredential(session, params.credentialKind))
      )
        unavailable();
      let receiptSecret: string;
      try {
        receiptSecret = receiptHashOf(params.secret);
      } catch (error) {
        storageUnavailable(error);
      }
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
  'core.integration.issueTracker.credential.save': defineWebCoreOperation(
    'core.integration.issueTracker.credential.save',
    { ...SAVE, params: SAVE.params.extend(WEB_CORE_KEYED_META) },
    async ({ session, params }) => {
      if (params.providerId !== JIRA_ISSUE_TRACKER_PROVIDER_ID) unavailable();
      const write = issueTrackerCredentialWriteOf(params.secret);
      const failed = (cause: unknown): never =>
        storageUnavailable(
          cause,
          write.kind === 'clear'
            ? "Your Jira connections can't be removed right now. Try again."
            : "Your Jira connections can't be saved right now. Try again.",
        );
      let receiptSecret: string | null = null;
      if (write.kind === 'set') {
        if (!(await acceptsJiraConnections(session))) unavailable();
        if (!holdsUsableJiraConnections(write.secret))
          throw refuse(
            'invalid_argument',
            "These Jira connections can't be read.",
          );
        try {
          receiptSecret = receiptHashOf(write.secret);
        } catch (error) {
          failed(error);
        }
      }
      return withTransactionalIdempotency(
        session,
        {
          name: 'core.integration.issueTracker.credential.save',
          result: SAVE.result,
        },
        params._meta.idempotencyKey,
        { providerId: params.providerId, secret: receiptSecret },
        async (tx) => {
          const { store } = CLOUD_INTEGRATION_CREDENTIAL_DEPS;
          const { externalId } = session.user;
          try {
            if (write.kind === 'clear')
              await store.clear(externalId, 'jira.apiToken', tx);
            else
              await saveCloudIntegrationCredential(
                store,
                externalId,
                'jira.apiToken',
                write.secret,
                tx,
              );
          } catch (error) {
            failed(error);
          }
          return { configured: write.kind === 'set' };
        },
      );
    },
  ),
};
