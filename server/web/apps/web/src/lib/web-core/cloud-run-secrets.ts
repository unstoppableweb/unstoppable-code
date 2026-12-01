// ---------------------------------------------------------------------------
// Hosted secrets for one cloud runner incarnation (CAN-6215, plan CP-27).
//
// The runner never calls the web core (ADR 31), so the web core cannot stage
// a grant the runner redeems remotely, as desktop's owner does (CAN-5067).
// Instead, at provisioning, for each incarnation:
//
// 1. Resolve the run's variables (`resolveCloudRunEnvironment`) and, for a
//    Personal run, the owner's Linear key as `<BRAND>_LINEAR_API_KEY`.
//    Public variables go into the start's `portableLaunch.env`; each secret
//    becomes a binding (`stored-secret`, family `environment`, record the
//    scope key, or `integration-token` `linear`), at most 64.
// 2. Record which secrets were read, through the lease fence, for the
//    incarnation's credential: names, binding fingerprints and the scope
//    that supplied each, never a value.
// 3. Put the values in one one-shot grant inside the incarnation's
//    bootstrap activation, for the one instruction the web core will send
//    (the start, or the control that resumes the run): the exact binding set
//    that instruction's `secrets` carries. The runner stages it in memory as
//    it starts and redeems it locally (`createActivationExecutionSecretSource`).
// 4. Hand back what records may keep: the binding fingerprints for the
//    delegation's `secrets`, and the digest of the activation's value-free
//    projection for its `activation.digest`, delivery `bootstrap-injection`.
// 5. Hand back a redaction guard (CAN-6170) that knows every value the
//    activation carries: the secrets, the relay token, the session key and
//    the AI Credits session key (CP-68). Nothing a runner sends that carries
//    one is stored.
//
// A resume after the runner is lost runs on a new incarnation, which is
// staged again from the current configuration, as desktop's resume rebuilds
// its secrets (CAN-5067 D8). Nothing here persists a value.
// ---------------------------------------------------------------------------

import 'server-only';
import { createHash, randomUUID } from 'node:crypto';
import {
  EXECUTION_SECRET_BINDINGS_MAX,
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
import {
  readCloudIntegrationCredential,
  type CloudIntegrationCredentialStore,
} from '@/lib/web-core/cloud-integration-credentials';
import {
  createCloudRunRedactionGuard,
  type CloudRunRedactionGuard,
} from '@/lib/web-core/cloud-run-redaction';
import type { IssuedRunnerCredential } from '@/lib/web-core/cloud-runner-credentials';
import type { CloudRunAiCreditsSession } from '@/lib/web-core/cloud-run-model-routes';
import type {
  WebCoreExecutionSecretReadBatch,
  WebCoreExecutionSecretReadInput,
  WebCoreLeaseFence,
} from '@/lib/web-core/run-records';

/** How long the runner may take to redeem its grant once it starts. */
export const CLOUD_RUNNER_SECRET_GRANT_DEFAULT_MS = 10 * 60_000;

/** The instruction an incarnation's grant is staged for. */
export interface CloudRunSecretAudience {
  readonly operation:
    | 'worker.pipeline.execution.start'
    | 'worker.pipeline.execution.resume'
    | 'worker.pipeline.execution.retry'
    | 'worker.pipeline.matrixJob.retry';
  /** The execution id for a start, the control's request id otherwise. */
  readonly key: string;
}

/** Where the audit is written; the run records outside tests. */
export interface CloudRunSecretAuditStore {
  record(
    fence: WebCoreLeaseFence,
    batch: WebCoreExecutionSecretReadBatch,
    now: Date,
  ): Promise<void>;
}

export interface StageCloudRunSecretsInput {
  readonly fence: WebCoreLeaseFence;
  /** The incarnation's credential, just issued (`issueRunnerCredential`). */
  readonly credential: IssuedRunnerCredential;
  /** The run's operation owner. */
  readonly owner: OperationOwner;
  /**
   * The incarnation's AI Credits session for its model routes (CP-68,
   * `mintCloudRunAiCreditsSession`), or null when the run has none.
   */
  readonly aiCredits?: CloudRunAiCreditsSession | null;
  /** When the incarnation's delegation lease ends unless renewed (CP-19). */
  readonly leaseExpiresAt?: Date;
  /** The run's cloud project, when it runs in one (CP-29). */
  readonly projectId?: string | null;
  readonly audience: CloudRunSecretAudience;
  /** The brand's primary environment prefix, such as `CANOPY`. */
  readonly envPrefix: string;
  readonly redeemWithinMs?: number;
  readonly environments: {
    readonly store: CloudEnvironmentStore;
    readonly directory: CloudEnvironmentDirectory;
  };
  readonly integrations: CloudIntegrationCredentialStore;
  readonly audit: CloudRunSecretAuditStore;
  readonly now?: Date;
}

/** What staging hands the provisioner, the start and the records. */
export interface StagedCloudRunSecrets {
  /**
   * The bootstrap body for the sandbox's process supervisor. Carries values:
   * hand it only to the supervisor's signed control body, never to a log,
   * record or reply.
   */
  readonly activation: CloudRunnerActivation;
  /** The delegation record's `activation`: a digest of the value-free projection. */
  readonly activationRecord: {
    readonly delivery: 'bootstrap-injection';
    readonly digest: string;
  };
  /** The staged instruction's `secrets` param. */
  readonly bindings: readonly ExecutionSecretBinding[];
  /** The delegation record's `secrets`. */
  readonly fingerprints: readonly DelegationSecretFingerprint[];
  /** Public variables, for the start's `portableLaunch.env`. */
  readonly env: Readonly<Record<string, string>>;
  /** Rejects whatever the runner sends that carries a value it was handed. */
  readonly guard: CloudRunRedactionGuard;
  /**
   * Every value the guard looks for, for a supervisor that keeps the
   * incarnation's staging encrypted at rest. Never log or record it.
   */
  readonly guardValues: readonly string[];
}

/** Why an incarnation's secrets could not be staged; it is not started. */
export class CloudRunSecretsError extends Error {
  readonly name = 'CloudRunSecretsError';
  constructor(
    readonly code: 'too_many' | 'too_large' | 'unavailable',
    message: string,
    options?: { readonly cause?: unknown },
  ) {
    super(message, options);
  }
}

/**
 * A binding's identity fingerprint, exactly as core-runtime's
 * `fingerprintExecutionSecretBinding` computes it (CAN-5067 D4). It digests
 * the binding, never the value.
 */
export function cloudRunSecretFingerprint(
  binding: ExecutionSecretBinding,
): string {
  return `sha256:${createHash('sha256')
    .update('canopy.execution-secret-binding.v1\0')
    .update(stableStringify(binding))
    .digest('hex')}`;
}

/** The delegation's `activation.digest`: SHA-256 of the value-free projection. */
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

export async function stageCloudRunSecrets(
  input: StageCloudRunSecretsInput,
): Promise<StagedCloudRunSecrets> {
  const now = input.now ?? new Date();
  let variables: Awaited<ReturnType<typeof resolveCloudRunEnvironment>>;
  let linearKey: string | null = null;
  try {
    variables = await resolveCloudRunEnvironment({
      owner: input.owner,
      projectId: input.projectId ?? null,
      store: input.environments.store,
      directory: input.environments.directory,
    });
    // A member's own key never reaches an organization's run.
    if (input.owner.kind === 'principal')
      linearKey = await readCloudIntegrationCredential(
        input.integrations,
        input.owner.id.replace(/^user:/, ''),
        'linear.apiToken',
      );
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
  // The integration wins over a variable of the same name, as on desktop
  // (CAN-5067 D13).
  if (linearKey !== null && linearKey.length > 0) {
    const name = `${input.envPrefix}_LINEAR_API_KEY`;
    const binding: ExecutionSecretBinding = {
      name,
      source: { kind: 'integration-token', provider: 'linear' },
    };
    delete env[name];
    secrets.set(name, {
      binding,
      value: linearKey,
      read: {
        name,
        fingerprint: cloudRunSecretFingerprint(binding),
        source: 'linear',
        scopeKey: null,
      },
    });
  }
  // Each scope fits on its own when saved; layered, they may not.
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
  // By name, so the same configuration always stages the same grant.
  const staged = [...secrets.values()].sort((left, right) =>
    left.binding.name < right.binding.name ? -1 : 1,
  );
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
  // Recorded before anything leaves the web core: a run that read a secret
  // is always on the audit, and a superseded epoch is refused here.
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
    ...staged.map(({ value }) => value),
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

/** The run records' audit write. */
export const WEB_CORE_CLOUD_RUN_SECRET_AUDIT: CloudRunSecretAuditStore = {
  record: async (fence, batch, now) => {
    const { recordWebCoreExecutionSecretReads } =
      await import('@/lib/web-core/run-records');
    await recordWebCoreExecutionSecretReads(fence, batch, now);
  },
};
