import { z } from 'zod';

import { CANOPY_IN_PROCESS_WORKER_TARGET_ID } from '../../common';
import { OperationKindSchema } from '../operation/schemas';

const id = z.string().min(1).max(512);
const timestamp = z.iso.datetime({ offset: true });

export const Sha256FingerprintSchema = z
  .string()
  .regex(/^sha256:[0-9a-f]{64}$/);

export const ExecutionTargetRecordSchema = z.strictObject({
  targetId: id,
  catalogKind: z.enum(['builtin', 'standalone', 'cloud', 'secondary_daemon']),
  profile: z.enum(['core', 'worker', 'core+worker']),
  leaseBinding: z.enum(['in-process', 'local', 'http']),
  activationDelivery: z.enum([
    'inline-parameters',
    'sealed-reference',
    'bootstrap-injection',
  ]),
  registeredAt: timestamp,
});
export type ExecutionTargetRecord = z.output<
  typeof ExecutionTargetRecordSchema
>;
export type ExecutionTargetRegistration = Omit<
  ExecutionTargetRecord,
  'registeredAt'
>;

export const IN_PROCESS_WORKER_TARGET: ExecutionTargetRegistration = {
  targetId: CANOPY_IN_PROCESS_WORKER_TARGET_ID,
  catalogKind: 'builtin',
  profile: 'core+worker',
  leaseBinding: 'in-process',
  activationDelivery: 'inline-parameters',
};

export const DELEGATION_LEASE_RELEASE_REASONS = [
  'process-ended',
  'child-terminal',
  'drained',
  'superseded',
  'expired',
  'revoked',
  'executor-lost',
] as const;
export const DelegationLeaseReleaseReasonSchema = z.enum(
  DELEGATION_LEASE_RELEASE_REASONS,
);
export type DelegationLeaseReleaseReason = z.output<
  typeof DelegationLeaseReleaseReasonSchema
>;

export const DelegationLeaseRenewalSchema = z.strictObject({
  renewedAt: timestamp,
  renewedBy: id,
});
export type DelegationLeaseRenewal = z.output<
  typeof DelegationLeaseRenewalSchema
>;

export const DelegationLeaseRecordSchema = z
  .strictObject({
    leaseId: id,
    targetId: id,
    binding: z.enum(['in-process', 'local', 'http']),
    signal: z.enum(['process_liveness', 'transport_close', 'renewal']),
    runEpoch: id,
    leaseEpoch: z.number().int().min(1).optional(),
    lastRenewal: DelegationLeaseRenewalSchema.nullable().optional(),
    acquiredAt: timestamp,
    renewAfterMs: z.number().int().min(0).nullable(),
    ttlMs: z.number().int().min(0).nullable(),
    expiresAt: timestamp.nullable(),
    releasedAt: timestamp.nullable(),
    releaseReason: DelegationLeaseReleaseReasonSchema.nullable(),
  })
  .refine(
    (lease): boolean =>
      lease.lastRenewal === undefined ||
      lease.lastRenewal === null ||
      lease.leaseEpoch !== undefined,
    {
      path: ['lastRenewal'],
      message: 'Only a lease with a lease epoch is renewed.',
    },
  );
export type DelegationLeaseRecord = z.output<
  typeof DelegationLeaseRecordSchema
>;
export type DelegationLeaseTerms = Pick<
  DelegationLeaseRecord,
  'binding' | 'signal' | 'renewAfterMs' | 'ttlMs'
>;

export const IN_PROCESS_LEASE_TERMS: DelegationLeaseTerms = {
  binding: 'in-process',
  signal: 'process_liveness',
  renewAfterMs: null,
  ttlMs: null,
};

export const DELEGATION_STATES = [
  'prepared',
  'dispatched',
  'reconciling',
  'unreachable',
  'completed',
  'failed',
  'cancelled',
] as const;
export const DelegationStateSchema = z.enum(DELEGATION_STATES);
export type DelegationState = z.output<typeof DelegationStateSchema>;
export const UNSETTLED_DELEGATION_STATES = [
  'prepared',
  'dispatched',
  'reconciling',
  'unreachable',
] as const satisfies readonly DelegationState[];

export const DelegationResolutionSchema = z.enum([
  'reply',
  'executor-receipt',
  'not-started',
  'unqueryable',
  'restart',
]);
export type DelegationResolution = z.output<typeof DelegationResolutionSchema>;

export const DelegationSecretFingerprintSchema = z.strictObject({
  name: z.string().min(1).max(256),
  fingerprint: Sha256FingerprintSchema,
});
export type DelegationSecretFingerprint = z.output<
  typeof DelegationSecretFingerprintSchema
>;

export const DELEGATION_SECRETS_MAX = 64;

export const DelegationRecordSchema = z.strictObject({
  delegationId: id,
  parentOperationId: id,
  childOperationId: id,
  rootOperationId: id,
  targetId: id,
  leaseId: id,
  operation: z.strictObject({
    name: OperationKindSchema,
    version: z.number().int().min(1),
    idempotency: z.enum(['keyed', 'none', 'inherent']),
  }),
  idempotencyKey: id,
  executorKey: id.nullable(),
  activation: z.strictObject({
    delivery: z.enum([
      'inline-parameters',
      'sealed-reference',
      'bootstrap-injection',
    ]),
    digest: Sha256FingerprintSchema,
  }),
  secrets: z
    .array(DelegationSecretFingerprintSchema)
    .max(DELEGATION_SECRETS_MAX),
  state: DelegationStateSchema,
  resolution: DelegationResolutionSchema.nullable(),
  createdAt: timestamp,
  dispatchedAt: timestamp.nullable(),
  settledAt: timestamp.nullable(),
  updatedAt: timestamp,
});
export type DelegationRecord = z.output<typeof DelegationRecordSchema>;

export type DelegationDispatchInput = Pick<
  DelegationRecord,
  | 'delegationId'
  | 'targetId'
  | 'leaseId'
  | 'operation'
  | 'idempotencyKey'
  | 'executorKey'
  | 'activation'
  | 'secrets'
>;
