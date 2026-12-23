import { z } from 'zod';
import {
  CanopyQueryRequestMetadataSchema,
  CanopyRequestMetadataSchema,
} from '../../common';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import {
  CanopyErrorPayloadSchema,
  canopyJsonValueSchemaWithin,
} from '../../errors';
import { inherentOperationErrorSchema } from '../shared';
import {
  CoreAutomationRunListParamsSchema,
  CoreAutomationRunRecordSchema,
  CoreAutomationRunResultSchema,
  CoreAutomationRunTargetSchema,
} from './runs';

// Read older and newer JSONL rows into the strict wire shape without
// forwarding additive fields to a client that does not understand them.
export const StoredAutomationRunSchema = z.object({
  ...CoreAutomationRunRecordSchema.shape,
  result: z.object(CoreAutomationRunResultSchema.shape).optional(),
  target: z.object(CoreAutomationRunTargetSchema.shape).optional(),
});

// Only the verified launching desktop may see private scheduler records. The
// window-facing projection and the hosted account checks precede this port.
export const AUTOMATION_STORE_GRANT = 'core.automation.store';
const revision = z
  .string()
  .regex(/^[a-f0-9]{64}$/)
  .nullable();
const activityId = CoreAutomationRunListParamsSchema.shape.activityId;
const json = canopyJsonValueSchemaWithin(12 * 1024 * 1024);
const grant = z.strictObject({
  accountId: z.string(),
  artifactId: z.string(),
  grantId: z.string(),
});
const activity = z
  .object({
    version: z.literal(1),
    id: activityId,
    name: z.string().min(1),
    enabled: z.boolean(),
    action: z.object({ type: z.string() }).catchall(json),
    schedule: z.object({ kind: z.string() }).catchall(json),
    createdAt: z.string(),
    updatedAt: z.string(),
    failureCount: z.number().nonnegative(),
  })
  .catchall(json);
const query = {
  idempotency: 'inherent',
  error: inherentOperationErrorSchema(['core.automation.unreadable']),
} as const;
const mutation = {
  ...query,
  idempotency: 'none',
  error: CanopyErrorPayloadSchema.extend({
    code: z
      .enum(['core.automation.unreadable', 'core.automation.revisionChanged'])
      .optional(),
    retry: z.strictObject({ kind: z.literal('never') }),
  }),
} as const;
const meta = CanopyRequestMetadataSchema.optional();
const queryMeta = CanopyQueryRequestMetadataSchema.optional();
const empty = z.strictObject({});
// A load must also carry older rows for the desktop's v1 compatibility
// normalization. Commits require the current record shape. A v1 file that a
// newer desktop wrote may carry top-level fields this one does not know:
// they load (and the daemon keeps them on commit) rather than block saves.
export const AUTOMATION_STATE_KNOWN_FIELDS = [
  'version',
  'updatedAt',
  'activities',
  'recentRuns',
  'removedScheduleHistory',
  'pendingGrantRevocations',
] as const;
export const AutomationStateResultSchema = z.strictObject({
  revision,
  state: z
    .object({
      version: z.literal(1),
      updatedAt: z.string().optional(),
      activities: z.array(json),
      recentRuns: z.array(json),
      removedScheduleHistory: json.optional(),
      pendingGrantRevocations: json.optional(),
    })
    .catchall(json)
    .nullable(),
});
export const AutomationStateCommitSchema = z.strictObject({
  expectedRevision: revision,
  activities: z.array(activity).max(10000),
  // Running entries do not consume the 100 terminal slots.
  recentRuns: z
    .array(CoreAutomationRunRecordSchema)
    .max(10100)
    .refine(
      (runs) => runs.filter((run) => run.status !== 'running').length <= 100,
    ),
  removedScheduleHistory: z.array(json).max(50).optional(),
  pendingGrantRevocations: z.array(grant).max(10000).optional(),
  _meta: meta,
});
// A schedule edit may also hand off a shared installation, archive its
// provenance or clear a grant in the same transaction. The target id names
// the only permitted change to the set of activities.
const edit = AutomationStateCommitSchema.extend({ activityId });
export type AutomationEdit = {
  kind: 'create' | 'update' | 'delete';
  activityId: string;
};
export const AutomationCommitResultSchema = z.strictObject({
  revision: revision.unwrap(),
  updatedAt: z.string(),
});
export const AutomationRunFindSchema = z.strictObject({
  activityId,
  by: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('run'), id: z.string() }),
    z.strictObject({ kind: z.literal('pipeline'), id: z.string() }),
  ]),
  _meta: queryMeta,
});
export const AutomationSettlementSchema = z.strictObject({
  newer: z.boolean(),
  failures: z.int().nonnegative(),
});
/**
 * CAN-9910 A2-core: Electron main's decisions for one run's end. The daemon
 * ends the run, appends it to history and applies its result to the routine
 * in one commit. `review` is main's shared workflow review hold: the review
 * to record and whether a one-time schedule turns back on.
 */
export const AutomationRunSettleSchema = z.strictObject({
  run: CoreAutomationRunRecordSchema.extend({ activityId }).refine(
    (run) => run.status !== 'running' && run.status !== 'missed',
  ),
  review: z
    .strictObject({
      review: z.strictObject({
        detectedAt: z.string().max(64),
        remoteId: z.string().min(1).max(256),
        pipelineName: z.string().max(1024).optional(),
      }),
      enable: z.boolean(),
    })
    .optional(),
  _meta: meta,
});
/**
 * `settled: false`: the run had already ended, so nothing changed and `run`
 * is its first end. `previousRevision` is the state this commit replaced.
 */
export const AutomationRunSettledSchema = z.strictObject({
  settled: z.boolean(),
  run: CoreAutomationRunRecordSchema,
  activity: activity.nullable(),
  previousRevision: revision,
  revision,
});
export type AutomationRunSettle = z.output<typeof AutomationRunSettleSchema>;
export type AutomationRunSettled = z.output<typeof AutomationRunSettledSchema>;
export const CORE_AUTOMATION_STORE_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.automation.state.get': defineCanopyQuery({
      ...query,
      plane: 'core',
      domain: 'automation',
      version: 1,
      placement: 'core-only',
      requiredGrants: [AUTOMATION_STORE_GRANT],
      params: z.strictObject({ _meta: queryMeta }),
      result: AutomationStateResultSchema,
    }),
    'core.automation.run.settlement': defineCanopyQuery({
      ...query,
      plane: 'core',
      domain: 'automation',
      version: 1,
      placement: 'core-only',
      requiredGrants: [AUTOMATION_STORE_GRANT],
      params: z.strictObject({
        activityId,
        startedAt: z.string(),
        _meta: queryMeta,
      }),
      result: AutomationSettlementSchema,
    }),
    'core.automation.run.find': defineCanopyQuery({
      ...query,
      plane: 'core',
      domain: 'automation',
      // 2: `host_unavailable` skip reason (CAN-9910 A1).
      // 3: `service_unavailable` failure reason (CAN-10252).
      // 4: `artifact_not_published` failure reason (CAN-10634).
      // 5: `no_credits` failure reason (CAN-5727).
      version: 5,
      placement: 'core-only',
      requiredGrants: [AUTOMATION_STORE_GRANT],
      params: AutomationRunFindSchema,
      result: z.strictObject({ run: CoreAutomationRunRecordSchema.nullable() }),
    }),
  });
export const CORE_AUTOMATION_STORE_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.automation.create': defineCanopyInstruction({
      ...mutation,
      plane: 'core',
      domain: 'automation',
      version: 1,
      placement: 'core-only',
      requiredGrants: [AUTOMATION_STORE_GRANT],
      params: edit,
      result: AutomationCommitResultSchema,
    }),
    'core.automation.update': defineCanopyInstruction({
      ...mutation,
      plane: 'core',
      domain: 'automation',
      version: 1,
      placement: 'core-only',
      requiredGrants: [AUTOMATION_STORE_GRANT],
      params: edit,
      result: AutomationCommitResultSchema,
    }),
    'core.automation.delete': defineCanopyInstruction({
      ...mutation,
      plane: 'core',
      domain: 'automation',
      version: 1,
      placement: 'core-only',
      requiredGrants: [AUTOMATION_STORE_GRANT],
      params: edit,
      result: AutomationCommitResultSchema,
    }),
    'core.automation.state.commit': defineCanopyInstruction({
      ...mutation,
      plane: 'core',
      domain: 'automation',
      version: 1,
      placement: 'core-only',
      requiredGrants: [AUTOMATION_STORE_GRANT],
      params: AutomationStateCommitSchema,
      result: AutomationCommitResultSchema,
    }),
    'core.automation.run.append': defineCanopyInstruction({
      ...mutation,
      plane: 'core',
      domain: 'automation',
      version: 1,
      placement: 'core-only',
      requiredGrants: [AUTOMATION_STORE_GRANT],
      params: z.strictObject({
        run: CoreAutomationRunRecordSchema.extend({ activityId }),
        _meta: meta,
      }),
      result: empty,
    }),
    'core.automation.run.settle': defineCanopyInstruction({
      ...mutation,
      plane: 'core',
      domain: 'automation',
      // 2: `service_unavailable` failure reason (CAN-10252).
      // 3: `artifact_not_published` failure reason (CAN-10634).
      // 4: `no_credits` failure reason (CAN-5727).
      version: 4,
      placement: 'core-only',
      requiredGrants: [AUTOMATION_STORE_GRANT],
      params: AutomationRunSettleSchema,
      result: AutomationRunSettledSchema,
    }),
    'core.automation.run.delete': defineCanopyInstruction({
      ...mutation,
      plane: 'core',
      domain: 'automation',
      version: 1,
      placement: 'core-only',
      requiredGrants: [AUTOMATION_STORE_GRANT],
      params: z.strictObject({ activityId, _meta: meta }),
      result: empty,
    }),
    'core.automation.run.prune': defineCanopyInstruction({
      ...mutation,
      plane: 'core',
      domain: 'automation',
      version: 1,
      placement: 'core-only',
      requiredGrants: [AUTOMATION_STORE_GRANT],
      params: z.strictObject({
        retentionDays: z.int().nonnegative(),
        _meta: meta,
      }),
      result: empty,
    }),
    'core.automation.run.migrate': defineCanopyInstruction({
      ...mutation,
      plane: 'core',
      domain: 'automation',
      version: 1,
      placement: 'core-only',
      requiredGrants: [AUTOMATION_STORE_GRANT],
      params: z.strictObject({ _meta: meta }),
      result: empty,
    }),
  });
export type AutomationStateCommit = z.output<
  typeof AutomationStateCommitSchema
>;
export type AutomationStateResult = z.output<
  typeof AutomationStateResultSchema
>;
export type AutomationRunFind = z.output<typeof AutomationRunFindSchema>;
