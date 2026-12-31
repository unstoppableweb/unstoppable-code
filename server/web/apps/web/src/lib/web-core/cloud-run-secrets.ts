import 'server-only';
import { createHash, randomUUID } from 'node:crypto';
import {
  EXECUTION_SECRET_BINDINGS_MAX,
  decodeJiraConnections,
  issueTrackerCredentialEnvSuffix,
  runSecretRedactionValues,
  type DelegationSecretFingerprint,
  type ExecutionSecretBinding,
  type OperationOwner,
} from '@canopy/protocol/canopy-core';
import { stableStringify } from '@canopy/protocol/plans';
import {
  CLOUD_RUNNER_ACTIVATION_KIND,
  CLOUD_RUNNER_SECRET_GRANT_MAX_MS,
  CloudRunnerActivationSchema,
  cloudRunnerActivationRecordOf,
  type CloudRunnerActivation,
} from '@canopy/protocol/pipeline-relay';
import {
  CLOUD_ENVIRONMENT_SECRET_FAMILY,
  cloudEnvironmentSecretRef,
  cloudRunEnvironmentFits,
  resolveCloudRunEnvironment,
  type CloudEnvironmentDirectory,
  type CloudEnvironmentStore,
} from '@/lib/web-core/cloud-environments';
import { loggerFor } from '@/lib/logger';
import {
  openCloudIntegrationCredential,
  readCloudIntegrationCredential,
  type CloudIntegrationCredentialStore,
} from '@/lib/web-core/cloud-integration-credentials';
import {
  createCloudRunRedactionGuard,
  type CloudRunRedactionGuard,
} from '@/lib/web-core/cloud-run-redaction';
import {
  CLOUD_RUN_SECRET_INTEGRATIONS,
  cloudRunSecretIntegrationServed,
  type CloudRunSecretIntegration,
} from '@/lib/web-core/cloud-run-supervisor-staging';
import { webCoreCauseLogField } from '@/lib/web-core/log-cause';
import type { IssuedRunnerCredential } from '@/lib/web-core/cloud-runner-credentials';
import type { CloudRunAiCreditsSession } from '@/lib/web-core/cloud-run-model-routes';
import type {
  WebCoreExecutionSecretReadBatch,
  WebCoreExecutionSecretReadInput,
  WebCoreLeaseFence,
} from '@/lib/web-core/run-records';

const log = loggerFor('cloud-run-secrets');

export const CLOUD_RUNNER_SECRET_GRANT_DEFAULT_MS = 10 * 60_000;

export interface CloudRunSecretAudience {
  readonly operation:
    | 'worker.pipeline.execution.start'
    | 'worker.pipeline.execution.resume'
    | 'worker.pipeline.execution.retry'
    | 'worker.pipeline.matrixJob.retry';
  readonly key: string;
}

export interface CloudRunSecretAuditStore {
  record(
    fence: WebCoreLeaseFence,
    batch: WebCoreExecutionSecretReadBatch,
    now: Date,
  ): Promise<void>;
}

export interface CloudRunIssueTrackerKey {
  readonly provider: string;
  readonly value: string;
}

export interface CloudRunIssueTrackerKeySources {
  readonly integrations: CloudIntegrationCredentialStore;
  readonly jiraOffered: (userExternalId: string) => Promise<boolean>;
}

export type CloudRunIssueTrackerKeyReader = (
  owner: OperationOwner,
  sources: CloudRunIssueTrackerKeySources,
) => Promise<readonly CloudRunIssueTrackerKey[]>;

export interface ResolveCloudRunSecretsInput extends CloudRunIssueTrackerKeySources {
  readonly owner: OperationOwner;
  readonly projectId?: string | null;
  readonly envPrefix: string;
  readonly environments: {
    readonly store: CloudEnvironmentStore;
    readonly directory: CloudEnvironmentDirectory;
  };
  readonly issueTrackerKeys?: CloudRunIssueTrackerKeyReader;
}

export interface StageCloudRunSecretsInput {
  readonly resolved: ResolvedCloudRunSecrets;
  readonly fence: WebCoreLeaseFence;
  readonly credential: IssuedRunnerCredential;
  readonly aiCredits?: CloudRunAiCreditsSession | null;
  readonly leaseExpiresAt?: Date;
  readonly audience: CloudRunSecretAudience;
  readonly redeemWithinMs?: number;
  readonly audit: CloudRunSecretAuditStore;
  readonly now?: Date;
}

export interface StagedCloudRunSecrets {
  readonly activation: CloudRunnerActivation;
  readonly activationRecord: {
    readonly delivery: 'bootstrap-injection';
    readonly digest: string;
  };
  readonly bindings: readonly ExecutionSecretBinding[];
  readonly fingerprints: readonly DelegationSecretFingerprint[];
  readonly env: Readonly<Record<string, string>>;
  readonly guard: CloudRunRedactionGuard;
  readonly guardValues: readonly string[];
}

export class CloudRunSecretsError extends Error {
  readonly name = 'CloudRunSecretsError';
  readonly provider?: string;
  constructor(
    readonly code: 'too_many' | 'too_large' | 'unavailable' | 'not_granted',
    message: string,
    {
      provider,
      ...options
    }: { readonly cause?: unknown; readonly provider?: string } = {},
  ) {
    super(message, options);
    this.provider = provider;
  }
}

export function cloudRunSecretNotGranted(
  provider: string,
): CloudRunSecretsError {
  return new CloudRunSecretsError(
    'not_granted',
    "This run needs an integration key that cloud runs can't use. Run the workflow on your computer instead.",
    { provider },
  );
}

export function cloudRunSecretFingerprint(
  binding: ExecutionSecretBinding,
): string {
  return `sha256:${createHash('sha256')
    .update('canopy.execution-secret-binding.v1\0')
    .update(stableStringify(binding))
    .digest('hex')}`;
}

export function cloudRunnerActivationDigest(
  activation: CloudRunnerActivation,
): string {
  return `sha256:${createHash('sha256')
    .update('canopy.cloud-runner.activation.v1\0')
    .update(stableStringify(cloudRunnerActivationRecordOf(activation)))
    .digest('hex')}`;
}

interface StagedSecret {
  readonly binding: ExecutionSecretBinding;
  readonly value: string;
  readonly read: WebCoreExecutionSecretReadInput;
}

export interface ResolvedCloudRunSecrets {
  readonly env: Readonly<Record<string, string>>;
  readonly secrets: readonly StagedSecret[];
}

type SavedKeyReader = (
  userExternalId: string,
  sources: CloudRunIssueTrackerKeySources,
) => Promise<string | null>;

const readSavedJiraConnections: SavedKeyReader = async (
  userExternalId,
  { integrations, jiraOffered },
) => {
  const sealed = await integrations.read(userExternalId, 'jira.apiToken');
  if (sealed === null || !(await jiraOffered(userExternalId))) return null;
  const unreadable = (error?: unknown): null => {
    log.warn('cloud_run_secrets.jira_connections_unreadable', {
      userExternalId,
      keyVersion: sealed.keyVersion,
      ...(error === undefined ? {} : { cause: webCoreCauseLogField(error) }),
    });
    return null;
  };
  try {
    const saved = openCloudIntegrationCredential(
      sealed,
      userExternalId,
      'jira.apiToken',
    );
    return decodeJiraConnections(saved) === null ? unreadable() : saved;
  } catch (error) {
    return unreadable(error);
  }
};

const SAVED_KEY_READERS: Readonly<
  Record<CloudRunSecretIntegration, SavedKeyReader>
> = {
  linear: (userExternalId, { integrations }) =>
    readCloudIntegrationCredential(
      integrations,
      userExternalId,
      'linear.apiToken',
    ),
  jira: readSavedJiraConnections,
};

const readCloudRunIssueTrackerKeys: CloudRunIssueTrackerKeyReader = async (
  owner,
  sources,
) => {
  if (owner.kind !== 'principal') return [];
  const userExternalId = owner.id.replace(/^user:/, '');
  const keys = await Promise.all(
    CLOUD_RUN_SECRET_INTEGRATIONS.map(async (provider) => ({
      provider,
      value: await SAVED_KEY_READERS[provider](userExternalId, sources),
    })),
  );
  return keys.flatMap(({ provider, value }) =>
    value === null ? [] : [{ provider, value }],
  );
};

export async function resolveCloudRunSecrets(
  input: ResolveCloudRunSecretsInput,
): Promise<ResolvedCloudRunSecrets> {
  let variables: Awaited<ReturnType<typeof resolveCloudRunEnvironment>>;
  let issueTrackerKeys: readonly CloudRunIssueTrackerKey[];
  try {
    variables = await resolveCloudRunEnvironment({
      owner: input.owner,
      projectId: input.projectId ?? null,
      store: input.environments.store,
      directory: input.environments.directory,
    });
    issueTrackerKeys = await (
      input.issueTrackerKeys ?? readCloudRunIssueTrackerKeys
    )(input.owner, input);
  } catch (error) {
    throw new CloudRunSecretsError(
      'unavailable',
      "This run's environment can't be read right now. Try again.",
      { cause: error },
    );
  }
  const env: Record<string, string> = {};
  const secrets = new Map<string, StagedSecret>();
  for (const variable of variables.values()) {
    if (!variable.secret) {
      env[variable.key] = variable.value;
      continue;
    }
    const binding: ExecutionSecretBinding = {
      name: variable.key,
      source: {
        kind: 'stored-secret',
        family: CLOUD_ENVIRONMENT_SECRET_FAMILY,
        record: variable.scopeKey,
        ref: cloudEnvironmentSecretRef(variable.scopeKey, variable.key),
      },
    };
    secrets.set(variable.key, {
      binding,
      value: variable.value,
      read: {
        name: variable.key,
        fingerprint: cloudRunSecretFingerprint(binding),
        source: 'environment',
        scopeKey: variable.scopeKey,
      },
    });
  }
  for (const { provider, value } of issueTrackerKeys) {
    if (value.length === 0) continue;
    if (!cloudRunSecretIntegrationServed(provider))
      throw cloudRunSecretNotGranted(provider);
    const name = `${input.envPrefix}_${issueTrackerCredentialEnvSuffix(provider)}`;
    const binding: ExecutionSecretBinding = {
      name,
      source: { kind: 'integration-token', provider },
    };
    delete env[name];
    secrets.set(name, {
      binding,
      value,
      read: {
        name,
        fingerprint: cloudRunSecretFingerprint(binding),
        source: provider,
        scopeKey: null,
      },
    });
  }
  if (
    !cloudRunEnvironmentFits([
      ...Object.entries(env).map(([key, value]) => ({
        key,
        value,
        secret: false,
      })),
      ...[...secrets.values()].map(({ binding, value }) => ({
        key: binding.name,
        value,
        secret: true,
      })),
    ])
  )
    throw new CloudRunSecretsError(
      'too_large',
      "This run's environment is too large. Remove variables or shorten their values.",
    );
  if (secrets.size > EXECUTION_SECRET_BINDINGS_MAX)
    throw new CloudRunSecretsError(
      'too_many',
      'This run would receive more than 64 secrets. Mark fewer variables as secret.',
    );
  return {
    env,
    secrets: [...secrets.values()].sort((left, right) =>
      left.binding.name < right.binding.name ? -1 : 1,
    ),
  };
}

export async function stageCloudRunSecrets(
  input: StageCloudRunSecretsInput,
): Promise<StagedCloudRunSecrets> {
  const now = input.now ?? new Date();
  const { env, secrets: staged } = input.resolved;
  const grantId = randomUUID();
  const activation = CloudRunnerActivationSchema.parse({
    kind: CLOUD_RUNNER_ACTIVATION_KIND,
    version: 1,
    delegationId: input.fence.delegationId,
    leaseEpoch: input.fence.leaseEpoch,
    credentialId: input.credential.credentialId,
    expiresAt: input.credential.expiresAt,
    ...(input.leaseExpiresAt === undefined
      ? {}
      : { leaseExpiresAt: input.leaseExpiresAt.toISOString() }),
    relay: { url: input.credential.relayUrl, token: input.credential.token },
    sessionKey: input.credential.sessionKey,
    ...(input.aiCredits
      ? {
          aiCredits: {
            proxyOrigin: input.aiCredits.proxyOrigin,
            token: input.aiCredits.token,
          },
        }
      : {}),
    secrets:
      staged.length === 0
        ? null
        : {
            grantId,
            audience: input.audience,
            redeemWithinMs: Math.min(
              input.redeemWithinMs ?? CLOUD_RUNNER_SECRET_GRANT_DEFAULT_MS,
              CLOUD_RUNNER_SECRET_GRANT_MAX_MS,
            ),
            entries: staged.map(({ binding, value }) => ({ binding, value })),
          },
  });
  await input.audit.record(
    input.fence,
    {
      credentialId: input.credential.credentialId,
      grantId,
      audience: input.audience,
      reads: staged.map(({ read }) => read),
    },
    now,
  );
  const guardValues = [
    ...staged.flatMap(({ value }) => runSecretRedactionValues(value)),
    input.credential.token,
    input.credential.sessionKey,
    ...(input.aiCredits ? [input.aiCredits.token] : []),
  ];
  return {
    activation,
    activationRecord: {
      delivery: 'bootstrap-injection',
      digest: cloudRunnerActivationDigest(activation),
    },
    bindings: staged.map(({ binding }) => binding),
    fingerprints: staged.map(({ read }) => ({
      name: read.name,
      fingerprint: read.fingerprint,
    })),
    env,
    guard: createCloudRunRedactionGuard(guardValues),
    guardValues,
  };
}

export const WEB_CORE_CLOUD_RUN_SECRET_AUDIT: CloudRunSecretAuditStore = {
  record: async (fence, batch, now) => {
    const { recordWebCoreExecutionSecretReads } =
      await import('@/lib/web-core/run-records');
    await recordWebCoreExecutionSecretReads(fence, batch, now);
  },
};
