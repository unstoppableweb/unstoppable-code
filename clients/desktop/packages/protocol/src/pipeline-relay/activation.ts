import { z } from 'zod';
import {
  EXECUTION_SECRET_BINDINGS_MAX,
  ExecutionSecretBindingSchema,
} from '../canopy-core/worker/execution-secrets';

export const CLOUD_RUNNER_ACTIVATION_KIND = 'canopy.cloud-runner.activation';

export const CLOUD_RUNNER_SECRET_GRANT_MAX_MS = 15 * 60_000;

export const CLOUD_RUNNER_SECRET_VALUE_MAX_LENGTH = 16_384;

export const CLOUD_RUNNER_SECRET_OPERATIONS = [
  'worker.pipeline.execution.start',
  'worker.pipeline.execution.resume',
  'worker.pipeline.execution.retry',
  'worker.pipeline.matrixJob.retry',
] as const;

export const CloudRunnerSecretAudienceSchema = z.strictObject({
  operation: z.enum(CLOUD_RUNNER_SECRET_OPERATIONS),
  key: z.string().min(1).max(512),
});

export const CloudRunnerSecretEntrySchema = z.strictObject({
  binding: ExecutionSecretBindingSchema,
  value: z
    .string()
    .max(CLOUD_RUNNER_SECRET_VALUE_MAX_LENGTH)
    .meta({ writeOnly: true }),
});

export const CloudRunnerSecretGrantSchema = z.strictObject({
  grantId: z.uuid(),
  audience: CloudRunnerSecretAudienceSchema,
  redeemWithinMs: z.number().int().min(1).max(CLOUD_RUNNER_SECRET_GRANT_MAX_MS),
  entries: z
    .array(CloudRunnerSecretEntrySchema)
    .min(1)
    .max(EXECUTION_SECRET_BINDINGS_MAX)
    .superRefine((entries, ctx) => {
      const names = new Set<string>();
      for (const { binding } of entries) {
        if (names.has(binding.name))
          ctx.addIssue({
            code: 'custom',
            message: 'Each secret binding names a different variable.',
          });
        names.add(binding.name);
      }
    }),
});
export type CloudRunnerSecretGrant = z.output<
  typeof CloudRunnerSecretGrantSchema
>;

export const CloudRunnerActivationSchema = z.strictObject({
  kind: z.literal(CLOUD_RUNNER_ACTIVATION_KIND),
  version: z.literal(1),
  delegationId: z.uuid(),
  leaseEpoch: z.number().int().min(1),
  credentialId: z.uuid(),
  expiresAt: z.iso.datetime({ offset: true }),
  leaseExpiresAt: z.iso.datetime({ offset: true }).optional(),
  relay: z.strictObject({
    url: z.url(),
    token: z.string().min(1).max(4096).meta({ writeOnly: true }),
  }),
  sessionKey: z
    .string()
    .regex(/^[A-Za-z0-9_-]{43}$/)
    .meta({ writeOnly: true }),
  secrets: CloudRunnerSecretGrantSchema.nullable(),
  aiCredits: z
    .strictObject({
      proxyOrigin: z.url(),
      token: z.string().min(1).max(512).meta({ writeOnly: true }),
    })
    .nullable()
    .optional(),
});
export type CloudRunnerActivation = z.output<
  typeof CloudRunnerActivationSchema
>;

export interface CloudRunnerActivationRecord {
  readonly kind: typeof CLOUD_RUNNER_ACTIVATION_KIND;
  readonly version: 1;
  readonly delegationId: string;
  readonly leaseEpoch: number;
  readonly credentialId: string;
  readonly expiresAt: string;
  readonly leaseExpiresAt?: string;
  readonly relayUrl: string;
  readonly secrets: {
    readonly grantId: string;
    readonly audience: z.output<typeof CloudRunnerSecretAudienceSchema>;
    readonly redeemWithinMs: number;
    readonly bindings: readonly z.output<typeof ExecutionSecretBindingSchema>[];
  } | null;
  readonly aiCreditsProxyOrigin?: string;
}

export function cloudRunnerActivationRecordOf(
  activation: CloudRunnerActivation,
): CloudRunnerActivationRecord {
  return {
    kind: activation.kind,
    version: activation.version,
    delegationId: activation.delegationId,
    leaseEpoch: activation.leaseEpoch,
    credentialId: activation.credentialId,
    expiresAt: activation.expiresAt,
    ...(activation.leaseExpiresAt === undefined
      ? {}
      : { leaseExpiresAt: activation.leaseExpiresAt }),
    relayUrl: activation.relay.url,
    secrets:
      activation.secrets === null
        ? null
        : {
            grantId: activation.secrets.grantId,
            audience: activation.secrets.audience,
            redeemWithinMs: activation.secrets.redeemWithinMs,
            bindings: activation.secrets.entries.map(({ binding }) => binding),
          },
    ...(activation.aiCredits
      ? { aiCreditsProxyOrigin: activation.aiCredits.proxyOrigin }
      : {}),
  };
}
