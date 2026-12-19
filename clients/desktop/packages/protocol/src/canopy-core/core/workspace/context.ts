import { z } from 'zod';

import { WORKSPACE_CONTEXT_ORGANIZATION_ROLES } from '../../../workspace-context';
import {
  CanopyErrorPayloadSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../../errors';
import {
  CanopyStreamCursorSchema,
  CanopyStreamEndSchema,
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
  defineCanopyStream,
  defineCanopyStreamRegistry,
} from '../../definitions';

/*
 * `core.workspace.context.*` (CAN-9912): the account-scoped navigation context
 * (Personal or one organization) served by the core daemon. Selecting a
 * context never grants access or changes execution ownership; authorization is
 * always re-derived from live membership.
 */

const id = z.string().min(1).max(512);

export const CORE_WORKSPACE_CONTEXT_GRANTS = {
  read: 'core.workspace.context.read',
  write: 'core.workspace.context.write',
  sync: 'core.workspace.context.sync',
} as const;

export const CORE_WORKSPACE_CONTEXT_ERROR_CODES = [
  'core.workspace.context.invalidOrganizationId',
  'core.workspace.context.unknownOrganization',
  'core.workspace.context.staleRevision',
] as const;

export type CoreWorkspaceContextErrorCode =
  (typeof CORE_WORKSPACE_CONTEXT_ERROR_CODES)[number];

export const CORE_WORKSPACE_CONTEXT_CHANGE_REASONS = [
  'switch',
  'departed',
  'account-change',
  'organizations',
] as const;

export const CoreWorkspaceContextChangeReasonSchema = z.enum(
  CORE_WORKSPACE_CONTEXT_CHANGE_REASONS,
);
export type CoreWorkspaceContextChangeReason = z.output<
  typeof CoreWorkspaceContextChangeReasonSchema
>;

export const CORE_WORKSPACE_CONTEXT_MAX_ORGANIZATIONS = 500;

export const CoreWorkspaceContextOrganizationRoleSchema = z.enum(
  WORKSPACE_CONTEXT_ORGANIZATION_ROLES,
);

export const CoreWorkspaceContextOrganizationSchema = z.strictObject({
  id,
  name: z.string().max(512),
  logoUrl: z.string().max(2_048).nullable().optional(),
  role: CoreWorkspaceContextOrganizationRoleSchema,
});
export type CoreWorkspaceContextOrganization = z.output<
  typeof CoreWorkspaceContextOrganizationSchema
>;

export const CoreWorkspaceContextSelectionSchema = z.discriminatedUnion(
  'kind',
  [
    z.strictObject({ kind: z.literal('personal') }),
    z.strictObject({
      kind: z.literal('organization'),
      organizationId: id,
    }),
  ],
);
export type CoreWorkspaceContextSelection = z.output<
  typeof CoreWorkspaceContextSelectionSchema
>;

export const CoreWorkspaceContextSnapshotSchema = z.strictObject({
  context: CoreWorkspaceContextSelectionSchema,
  revision: z.number().int().nonnegative(),
  organizations: z
    .array(CoreWorkspaceContextOrganizationSchema)
    .max(CORE_WORKSPACE_CONTEXT_MAX_ORGANIZATIONS),
  accountEpoch: z.number().int().nonnegative(),
});
export type CoreWorkspaceContextSnapshot = z.output<
  typeof CoreWorkspaceContextSnapshotSchema
>;

export const CoreWorkspaceContextEventSchema =
  CoreWorkspaceContextSnapshotSchema.extend({
    reason: CoreWorkspaceContextChangeReasonSchema,
  });
export type CoreWorkspaceContextEvent = z.output<
  typeof CoreWorkspaceContextEventSchema
>;

/**
 * Minor schema revision 2 of `core.workspace.context.get` (protocol rule 5,
 * CAN-10242): a caller that sends `revision: 2` also gets the context's
 * `instanceId`, drawn each time the core's context starts. A restart starts
 * the revision and `accountEpoch` over, never the instance. Send it only to
 * a core that advertises the revision; an older core's strict params refuse
 * it.
 */
const CORE_WORKSPACE_CONTEXT_GET_INSTANCE_REVISION = 2;
export const CORE_WORKSPACE_CONTEXT_SCHEMA_REVISIONS: Readonly<
  Record<string, number>
> = {
  'core.workspace.context.get': CORE_WORKSPACE_CONTEXT_GET_INSTANCE_REVISION,
};

export const CoreWorkspaceContextGetParamsSchema = z.union([
  z.strictObject({}),
  z.strictObject({
    revision: z.literal(CORE_WORKSPACE_CONTEXT_GET_INSTANCE_REVISION),
  }),
]);
export type CoreWorkspaceContextGetParams = z.output<
  typeof CoreWorkspaceContextGetParamsSchema
>;

export const CoreWorkspaceContextInstanceSnapshotSchema =
  CoreWorkspaceContextSnapshotSchema.extend({ instanceId: id });
/**
 * Optional on the wire so the result stays compatible at version 1; a
 * revision 2 caller checks it with the strict instance schema.
 */
const CoreWorkspaceContextGetResultSchema =
  CoreWorkspaceContextSnapshotSchema.extend({ instanceId: id.optional() });

export const CoreWorkspaceContextSetParamsSchema = z.strictObject({
  context: CoreWorkspaceContextSelectionSchema,
  expectedRevision: z.number().int().nonnegative().optional(),
});
export type CoreWorkspaceContextSetParams = z.output<
  typeof CoreWorkspaceContextSetParamsSchema
>;

export const CoreWorkspaceContextReconcileSchema = z.strictObject({
  reloadPersisted: z.boolean().optional(),
  selection: z
    .strictObject({
      context: CoreWorkspaceContextSelectionSchema,
      revision: z.number().int().nonnegative(),
    })
    .optional(),
  revisionFloor: z.number().int().nonnegative().optional(),
  hasPriorAccount: z.boolean().optional(),
});
export type CoreWorkspaceContextReconcile = z.output<
  typeof CoreWorkspaceContextReconcileSchema
>;

export const CoreWorkspaceContextSyncAccountParamsSchema = z.strictObject({
  accountId: id.nullable(),
  personalOrganizationId: id.nullable().optional(),
  organizations: z
    .array(CoreWorkspaceContextOrganizationSchema)
    .max(CORE_WORKSPACE_CONTEXT_MAX_ORGANIZATIONS),
  organizationProjectsAvailable: z.boolean(),
  reconcile: CoreWorkspaceContextReconcileSchema.optional(),
});
export type CoreWorkspaceContextSyncAccountParams = z.output<
  typeof CoreWorkspaceContextSyncAccountParamsSchema
>;

export const CoreWorkspaceContextEventsParamsSchema = z.strictObject({
  cursor: CanopyStreamCursorSchema.nullable().optional(),
});
export type CoreWorkspaceContextEventsParams = z.output<
  typeof CoreWorkspaceContextEventsParamsSchema
>;

export const CoreWorkspaceContextEventsOpenResultSchema = z.strictObject({
  subscriptionId: id,
  acceptedCursor: CanopyStreamCursorSchema.nullable(),
});

export const CoreWorkspaceContextErrorSchema = CanopyErrorPayloadSchema.extend({
  code: z.enum(CORE_WORKSPACE_CONTEXT_ERROR_CODES).optional(),
  retry: CanopyQueryRetryDirectiveSchema,
});

export const CoreWorkspaceContextEventsEndSchema = CanopyStreamEndSchema.extend(
  {
    error: CoreWorkspaceContextErrorSchema.nullable(),
  },
);

export const CORE_WORKSPACE_CONTEXT_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.workspace.context.get': defineCanopyQuery({
      plane: 'core',
      domain: 'workspace',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_WORKSPACE_CONTEXT_GRANTS.read],
      params: CoreWorkspaceContextGetParamsSchema,
      result: CoreWorkspaceContextGetResultSchema,
      error: CoreWorkspaceContextErrorSchema,
    }),
  });

export const CORE_WORKSPACE_CONTEXT_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.workspace.context.set': defineCanopyInstruction({
      plane: 'core',
      domain: 'workspace',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_WORKSPACE_CONTEXT_GRANTS.write],
      params: CoreWorkspaceContextSetParamsSchema,
      result: CoreWorkspaceContextSnapshotSchema,
      error: CoreWorkspaceContextErrorSchema,
    }),
    'core.workspace.context.syncAccount': defineCanopyInstruction({
      plane: 'core',
      domain: 'workspace',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_WORKSPACE_CONTEXT_GRANTS.sync],
      params: CoreWorkspaceContextSyncAccountParamsSchema,
      result: CoreWorkspaceContextSnapshotSchema,
      error: CoreWorkspaceContextErrorSchema,
    }),
  });

export const CORE_WORKSPACE_CONTEXT_STREAM_DEFINITIONS =
  defineCanopyStreamRegistry('core', {
    'core.workspace.context.events': defineCanopyStream({
      plane: 'core',
      domain: 'workspace',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_WORKSPACE_CONTEXT_GRANTS.read],
      params: CoreWorkspaceContextEventsParamsSchema,
      openResult: CoreWorkspaceContextEventsOpenResultSchema,
      item: CoreWorkspaceContextEventSchema,
      end: CoreWorkspaceContextEventsEndSchema,
      error: CoreWorkspaceContextErrorSchema,
    }),
  });
