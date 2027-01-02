import { z } from 'zod';

import { CanopyWorkspaceScopeSchema } from '../../common';
import { CanopyStreamCursorSchema } from '../../definitions';
import { CanopyJsonValueSchema } from '../../errors';
import {
  DelegationLeaseReleaseReasonSchema,
  DelegationLeaseRenewalSchema,
  DelegationRecordSchema,
  DelegationResolutionSchema,
  ExecutionTargetRecordSchema,
} from '../delegation/records';
import {
  OPERATION_LIMITS,
  OPERATION_TERMINAL_STATUSES,
  OperationCancellationSchema,
  OperationEventTypeSchema,
  OperationFailureSchema,
  OperationKindSchema,
  OperationOriginSchema,
  OperationOwnerSchema,
  OperationRecordSchema,
  OperationRestartClassSchema,
  OperationStatusSchema,
} from '../operation/schemas';

const id = z.string().min(1).max(512);
const timestamp = z.iso.datetime({ offset: true });

export const OPERATION_LEDGER_LIMITS = {
  admissionRunsMax: 256,
  domainsMax: 64,
  domainKindsMax: 64,
  delegationsPageMax: 500,
  headValueMax: 4_096,
} as const;

export const OperationLedgerReceiptInputSchema = z.strictObject({
  caller: id,
  idempotencyKey: id,
  fingerprint: id,
  attemptToken: id.optional(),
});

export const OperationLedgerAcceptRequestSchema = z.strictObject({
  kind: OperationKindSchema,
  status: z.enum(['queued', 'running']).optional(),
  receipt: OperationLedgerReceiptInputSchema.optional(),
  origin: OperationOriginSchema,
  owner: OperationOwnerSchema,
  scope: CanopyWorkspaceScopeSchema.optional(),
  parentOperationId: id.optional(),
  authorityId: id.nullable().optional(),
  executionTargetId: id.nullable().optional(),
  runtimeDelegationId: id.nullable().optional(),
});

export const OperationLedgerEventSchema = z.strictObject({
  sequence: z.number().int().min(1),
  event: OperationEventTypeSchema,
  previousStatus: OperationStatusSchema.nullable(),
  occurredAt: timestamp,
  operation: OperationRecordSchema,
});

export const OperationLedgerAcceptResultSchema = z.discriminatedUnion(
  'status',
  [
    z.strictObject({
      status: z.literal('accepted'),
      operation: OperationRecordSchema,
      event: OperationLedgerEventSchema,
    }),
    z.strictObject({
      status: z.enum(['in-progress', 'replay', 'replay-expired']),
      operation: OperationRecordSchema,
    }),
  ],
);

export const OperationLedgerTerminalSchema = z.strictObject({
  status: z.enum(OPERATION_TERMINAL_STATUSES),
  outcome: CanopyJsonValueSchema.optional(),
  error: OperationFailureSchema.optional(),
});

const NON_TERMINAL = z.enum(['queued', 'running', 'paused']);

const OperationChangeSchema = z.strictObject({
  operation: OperationRecordSchema,
  event: OperationLedgerEventSchema.nullable(),
});

const DelegationChangeSchema = z.strictObject({
  delegation: DelegationRecordSchema,
  change: OperationChangeSchema,
});

const DelegationLeaseSchema = z.strictObject({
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
});

const DelegationLeaseTermsSchema = DelegationLeaseSchema.pick({
  binding: true,
  signal: true,
  renewAfterMs: true,
  ttlMs: true,
});

const ExecutionTargetRegistrationSchema = ExecutionTargetRecordSchema.omit({
  registeredAt: true,
});

const DelegationDispatchInputSchema = DelegationRecordSchema.pick({
  delegationId: true,
  targetId: true,
  leaseId: true,
  operation: true,
  idempotencyKey: true,
  executorKey: true,
  activation: true,
  secrets: true,
});

const OperationIdParamsSchema = z.strictObject({ operationId: id });
const OperationResultSchema = z.strictObject({
  operation: OperationRecordSchema,
});
const OperationOrNullResultSchema = z.strictObject({
  operation: OperationRecordSchema.nullable(),
});
const DelegationIdParamsSchema = z.strictObject({ delegationId: id });

export const CoreOperationLedgerGetParamsSchema = OperationIdParamsSchema;
export const CoreOperationLedgerGetResultSchema = OperationOrNullResultSchema;

export const CoreOperationLedgerListParamsSchema = z.strictObject({
  scope: CanopyWorkspaceScopeSchema.optional(),
  statuses: z.array(OperationStatusSchema).min(1).max(6).optional(),
  kinds: z
    .array(OperationKindSchema)
    .min(1)
    .max(OPERATION_LIMITS.listKindsMax)
    .optional(),
  parentOperationId: id.optional(),
  limit: z.number().int().min(1).max(OPERATION_LIMITS.listPageMax),
  after: z.strictObject({ createdAt: timestamp, operationId: id }).optional(),
});
export const CoreOperationLedgerListResultSchema = z.strictObject({
  items: z.array(OperationRecordSchema).max(OPERATION_LIMITS.listPageMax),
  next: z.strictObject({ createdAt: timestamp, operationId: id }).nullable(),
  eventsHead: z.number().int().min(0),
});

export const CoreOperationLedgerLookupReceiptParamsSchema = z.strictObject({
  kind: OperationKindSchema,
  receipt: OperationLedgerReceiptInputSchema,
});
export const CoreOperationLedgerLookupReceiptResultSchema = z.strictObject({
  lookup: z.discriminatedUnion('status', [
    z.strictObject({ status: z.enum(['none', 'key-reused']) }),
    z.strictObject({
      status: z.enum(['in-progress', 'replay', 'replay-expired']),
      operation: OperationRecordSchema,
      ownAttempt: z.boolean().optional(),
      event: OperationLedgerEventSchema.optional(),
    }),
  ]),
});

export const CoreOperationLedgerStatusBeforeRestartParamsSchema =
  OperationIdParamsSchema;
export const CoreOperationLedgerStatusBeforeRestartResultSchema =
  z.strictObject({ status: OperationStatusSchema.nullable() });

export const CoreOperationLedgerSourceHeadParamsSchema = z.strictObject({
  source: id,
  subject: id,
});
export const CoreOperationLedgerSourceHeadResultSchema = z.strictObject({
  value: z.string().max(OPERATION_LEDGER_LIMITS.headValueMax).nullable(),
});

export const CoreOperationLedgerGetDelegationParamsSchema =
  DelegationIdParamsSchema;
export const CoreOperationLedgerGetDelegationResultSchema = z.strictObject({
  delegation: DelegationRecordSchema.nullable(),
});

export const CoreOperationLedgerListDelegationsParamsSchema = z.strictObject({
  parentOperationId: id,
  after: id.optional(),
  limit: z
    .number()
    .int()
    .min(1)
    .max(OPERATION_LEDGER_LIMITS.delegationsPageMax),
});
export const CoreOperationLedgerListDelegationsResultSchema = z.strictObject({
  delegations: z
    .array(DelegationRecordSchema)
    .max(OPERATION_LEDGER_LIMITS.delegationsPageMax),
  next: id.nullable(),
});

const AcceptPositionSchema = z.number().int().min(1);

export const CoreOperationLedgerListUnfinishedParamsSchema = z
  .strictObject({
    kinds: z
      .array(OperationKindSchema)
      .min(1)
      .max(
        OPERATION_LEDGER_LIMITS.domainsMax *
          OPERATION_LEDGER_LIMITS.domainKindsMax,
      )
      .optional(),
    parentOperationId: id.optional(),
    after: AcceptPositionSchema.optional(),
    limit: z.number().int().min(1).max(OPERATION_LIMITS.listPageMax),
  })
  .refine(
    ({ kinds, parentOperationId }) =>
      kinds !== undefined || parentOperationId !== undefined,
    { message: 'Name the kinds or the parent operation.' },
  );
export const CoreOperationLedgerListUnfinishedResultSchema = z.strictObject({
  items: z.array(OperationRecordSchema).max(OPERATION_LIMITS.listPageMax),
  next: AcceptPositionSchema.nullable(),
  eventsHead: z.number().int().min(0),
});

export const OperationLedgerDomainSchema = z.strictObject({
  domain: id,
  kinds: z
    .array(OperationKindSchema)
    .min(1)
    .max(OPERATION_LEDGER_LIMITS.domainKindsMax),
  restartClass: OperationRestartClassSchema,
});

export const CoreOperationLedgerRegisterDomainsParamsSchema = z.strictObject({
  ownerRun: id,
  domains: z
    .array(OperationLedgerDomainSchema)
    .max(OPERATION_LEDGER_LIMITS.domainsMax),
});
export const CoreOperationLedgerRegisterDomainsResultSchema = z.strictObject({
  ledgerId: id,
  eventsHead: z.number().int().min(0),
  runEpoch: id,
  claimId: id,
  resumed: z.boolean(),
});

export const CoreOperationLedgerAdmitParamsSchema = z.strictObject({
  request: OperationLedgerAcceptRequestSchema,
});
export const CoreOperationLedgerAdmitResultSchema = z.strictObject({
  result: OperationLedgerAcceptResultSchema,
});

export const CoreOperationLedgerAdmitInitiatedRunsParamsSchema = z.strictObject(
  {
    head: z
      .strictObject({
        source: id,
        subject: id,
        value: z.string().max(OPERATION_LEDGER_LIMITS.headValueMax),
      })
      .optional(),
    runs: z
      .array(
        z.strictObject({
          request: OperationLedgerAcceptRequestSchema,
          finishAs: OperationLedgerTerminalSchema.optional(),
        }),
      )
      .max(OPERATION_LEDGER_LIMITS.admissionRunsMax),
  },
);
export const CoreOperationLedgerAdmitInitiatedRunsResultSchema = z.strictObject(
  {
    outcomes: z
      .array(
        z.discriminatedUnion('status', [
          z.strictObject({
            status: z.enum(['accepted', 'stopped', 'duplicate']),
            operation: OperationRecordSchema,
          }),
          z.strictObject({ status: z.literal('keyReused') }),
        ]),
      )
      .max(OPERATION_LEDGER_LIMITS.admissionRunsMax),
  },
);

export const CoreOperationLedgerAdmitFinishedParamsSchema = z.strictObject({
  request: OperationLedgerAcceptRequestSchema,
  terminal: OperationLedgerTerminalSchema,
});
export const CoreOperationLedgerAdmitFinishedResultSchema = z.strictObject({
  status: z.enum(['accepted', 'duplicate']),
  operation: OperationRecordSchema,
});

export const CoreOperationLedgerFinishCancelledParamsSchema = z.strictObject({
  operationId: id,
  intent: OperationCancellationSchema.optional(),
});
export const CoreOperationLedgerFinishCancelledResultSchema = z.strictObject(
  {},
);

export const CoreOperationLedgerPlaceInProcessWorkerParamsSchema =
  z.strictObject({
    target: ExecutionTargetRegistrationSchema,
    terms: DelegationLeaseTermsSchema,
  });
export const CoreOperationLedgerPlaceInProcessWorkerResultSchema =
  z.strictObject({ lease: DelegationLeaseSchema });

export const CoreOperationLedgerAcceptDispatchParamsSchema = z.strictObject({
  request: OperationLedgerAcceptRequestSchema.extend({
    parentOperationId: id,
    runtimeDelegationId: id,
  }),
  dispatch: DelegationDispatchInputSchema,
});
export const CoreOperationLedgerAcceptDispatchResultSchema = z.strictObject({
  result: OperationLedgerAcceptResultSchema,
  delegation: DelegationRecordSchema,
});

export const CoreOperationLedgerMarkDispatchedParamsSchema =
  DelegationIdParamsSchema;
export const CoreOperationLedgerMarkDispatchedResultSchema =
  DelegationChangeSchema;

export const CoreOperationLedgerMarkDelegationParamsSchema = z.strictObject({
  delegationId: id,
  state: z.enum(['reconciling', 'unreachable']),
});
export const CoreOperationLedgerMarkDelegationResultSchema = z.strictObject({
  delegation: DelegationRecordSchema,
});

export const CoreOperationLedgerSettleDispatchParamsSchema = z.strictObject({
  delegationId: id,
  settlement: OperationLedgerTerminalSchema.extend({
    resolution: DelegationResolutionSchema,
  }),
});
export const CoreOperationLedgerSettleDispatchResultSchema =
  DelegationChangeSchema;

export const CoreOperationLedgerTransitionParamsSchema = z.strictObject({
  operationId: id,
  status: NON_TERMINAL,
});
export const CoreOperationLedgerTransitionResultSchema = OperationResultSchema;

export const CoreOperationLedgerReportProgressParamsSchema = z.strictObject({
  operationId: id,
  progress: z.number().min(0).max(1),
});
export const CoreOperationLedgerReportProgressResultSchema =
  OperationResultSchema;

export const CoreOperationLedgerFinishParamsSchema = z.strictObject({
  operationId: id,
  terminal: OperationLedgerTerminalSchema,
});
export const CoreOperationLedgerFinishResultSchema = OperationResultSchema;

export const CoreOperationLedgerFinishOrRecordParamsSchema =
  CoreOperationLedgerFinishParamsSchema;
export const CoreOperationLedgerFinishOrRecordResultSchema =
  OperationOrNullResultSchema;

export const CoreOperationLedgerTransitionOrRecordParamsSchema =
  CoreOperationLedgerTransitionParamsSchema;
export const CoreOperationLedgerTransitionOrRecordResultSchema =
  OperationOrNullResultSchema;

export const CoreOperationLedgerCancelIntentParamsSchema = z.strictObject({
  operationId: id,
  reason: z.string().min(1).max(OPERATION_LIMITS.reasonMax),
  requestedBy: id,
  expectedRevision: z.number().int().min(1).optional(),
});
export const CoreOperationLedgerCancelIntentResultSchema = z.strictObject({
  operation: OperationRecordSchema,
  outcome: z.enum(['recorded', 'already-terminal']),
  created: z.boolean().optional(),
});

export const CoreOperationLedgerWithdrawCancelIntentParamsSchema =
  OperationIdParamsSchema;
export const CoreOperationLedgerWithdrawCancelIntentResultSchema =
  OperationChangeSchema;

export const CoreOperationLedgerRecordRecoveryParamsSchema = z.strictObject({
  operationId: id,
  restartClass: z.enum(['resumable', 'reattachable']),
  recovery: z.discriminatedUnion('status', [
    z.strictObject({ status: z.enum(['running', 'queued']) }),
    z.strictObject({
      status: z.literal('completed'),
      outcome: CanopyJsonValueSchema.optional(),
    }),
    z.strictObject({
      status: z.literal('failed'),
      error: OperationFailureSchema,
    }),
    z.strictObject({ status: z.enum(['cancelled', 'lost']) }),
  ]),
  runEpoch: id,
});
export const CoreOperationLedgerRecordRecoveryResultSchema = z.strictObject({
  operation: OperationRecordSchema.nullable(),
});

export const CoreOperationLedgerEventsParamsSchema = z.strictObject({
  cursor: CanopyStreamCursorSchema.nullable().optional(),
});
export const CoreOperationLedgerEventsOpenResultSchema = z.strictObject({
  subscriptionId: id,
  acceptedCursor: CanopyStreamCursorSchema.nullable(),
});
export const CoreOperationLedgerEventsItemSchema = OperationLedgerEventSchema;
