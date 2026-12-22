import { z } from 'zod';
import {
  CanopyStreamEndSchema,
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyStream,
  defineCanopyStreamRegistry,
} from '../../definitions';
import { inherentOperationErrorSchema } from '../shared';

/**
 * Launching desktop proven peer only (CAN-9912 L6): personal-to-organization
 * project conversion and terminal status acknowledgement write
 * `<data>/personal-organization-upgrade.json`.
 */
export const CORE_WORKSPACE_PERSONAL_UPGRADE_CONVERSION_GRANTS = {
  write: 'core.workspace.personalUpgrade.write',
} as const;

export const CORE_WORKSPACE_PERSONAL_UPGRADE_MAX_SELECTION = 1_000;
export const CORE_WORKSPACE_PERSONAL_UPGRADE_MAX_NAME_LENGTH = 1_024;
export const CORE_WORKSPACE_PERSONAL_UPGRADE_MAX_REASON_LENGTH = 2_048;
export const CORE_WORKSPACE_PERSONAL_UPGRADE_MAX_ACCOUNT_ID_LENGTH = 512;

const WorkspaceIdSchema = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/);

const UuidSchema = z.uuid();

export const CoreWorkspacePersonalUpgradeOutcomeSchema = z.strictObject({
  workspaceId: WorkspaceIdSchema,
  name: z
    .string()
    .max(CORE_WORKSPACE_PERSONAL_UPGRADE_MAX_NAME_LENGTH)
    .optional(),
  kind: z.enum(['single-repo', 'multi-repo']).optional(),
  stage: z.enum([
    'queued',
    'member-created',
    'converted',
    'shared',
    'complete',
  ]),
  outcome: z.enum([
    'pending',
    'moved',
    'converted-private',
    'not-personal',
    'workspace-not-found',
    'limit-reached',
    'repositories-not-in-team',
    'offline',
    'account-changed',
    'failed',
  ]),
  projectId: UuidSchema.optional(),
  creationStarted: z.boolean().optional(),
  reasonCode: z.literal('invalid-canopy-json').optional(),
  reason: z
    .string()
    .max(CORE_WORKSPACE_PERSONAL_UPGRADE_MAX_REASON_LENGTH)
    .optional(),
  refreshWarning: z.boolean().optional(),
});
export type CoreWorkspacePersonalUpgradeOutcome = z.output<
  typeof CoreWorkspacePersonalUpgradeOutcomeSchema
>;

export const CoreWorkspacePersonalUpgradeOperationSchema = z.strictObject({
  operationId: UuidSchema,
  accountId: z
    .string()
    .min(1)
    .max(CORE_WORKSPACE_PERSONAL_UPGRADE_MAX_ACCOUNT_ID_LENGTH),
  organizationId: UuidSchema,
  desktopSessionId: z
    .string()
    .min(1)
    .max(CORE_WORKSPACE_PERSONAL_UPGRADE_MAX_ACCOUNT_ID_LENGTH)
    .optional(),
  selection: z
    .array(WorkspaceIdSchema)
    .max(CORE_WORKSPACE_PERSONAL_UPGRADE_MAX_SELECTION),
  projects: z
    .array(CoreWorkspacePersonalUpgradeOutcomeSchema)
    .max(CORE_WORKSPACE_PERSONAL_UPGRADE_MAX_SELECTION),
  terminalReason: z.literal('invalid-canopy-json').optional(),
  journaled: z.literal(false).optional(),
  updatedAt: z.string().datetime(),
});
export type CoreWorkspacePersonalUpgradeOperation = z.output<
  typeof CoreWorkspacePersonalUpgradeOperationSchema
>;

export const CoreWorkspacePersonalUpgradeStatusParamsSchema = z.strictObject({
  operationId: UuidSchema,
  acknowledgeTerminal: z.literal(true).optional(),
});
export type CoreWorkspacePersonalUpgradeStatusParams = z.output<
  typeof CoreWorkspacePersonalUpgradeStatusParamsSchema
>;

export const CoreWorkspacePersonalUpgradeStatusResultSchema = z.strictObject({
  operation: CoreWorkspacePersonalUpgradeOperationSchema.nullable(),
});
export type CoreWorkspacePersonalUpgradeStatusResult = z.output<
  typeof CoreWorkspacePersonalUpgradeStatusResultSchema
>;

export const CoreWorkspacePersonalUpgradeConvertParamsSchema = z.strictObject({
  operationId: UuidSchema,
  organizationId: UuidSchema,
  workspaceIds: z
    .array(WorkspaceIdSchema)
    .max(CORE_WORKSPACE_PERSONAL_UPGRADE_MAX_SELECTION),
  workspaceId: WorkspaceIdSchema.optional(),
  submissionId: UuidSchema.optional(),
  retryWorkspaceIds: z
    .array(WorkspaceIdSchema)
    .max(CORE_WORKSPACE_PERSONAL_UPGRADE_MAX_SELECTION)
    .optional(),
  retry: z.boolean().optional(),
  background: z.boolean().optional(),
});
export type CoreWorkspacePersonalUpgradeConvertParams = z.output<
  typeof CoreWorkspacePersonalUpgradeConvertParamsSchema
>;

export const CoreWorkspacePersonalUpgradeConvertResultSchema = z.strictObject({
  operation: CoreWorkspacePersonalUpgradeOperationSchema,
});
export type CoreWorkspacePersonalUpgradeConvertResult = z.output<
  typeof CoreWorkspacePersonalUpgradeConvertResultSchema
>;

export const CORE_WORKSPACE_PERSONAL_UPGRADE_ERROR_CODES = [
  'core.workspace.personalUpgrade.accountChanged',
  'core.workspace.personalUpgrade.destinationUnavailable',
  'core.workspace.personalUpgrade.invalidRequest',
  'core.workspace.personalUpgrade.journalUnreadable',
  'core.workspace.personalUpgrade.notOwned',
  'core.workspace.personalUpgrade.storageUnavailable',
] as const;
export type CoreWorkspacePersonalUpgradeErrorCode =
  (typeof CORE_WORKSPACE_PERSONAL_UPGRADE_ERROR_CODES)[number];

export const CoreWorkspacePersonalUpgradeConversionErrorSchema =
  inherentOperationErrorSchema(CORE_WORKSPACE_PERSONAL_UPGRADE_ERROR_CODES);

const BASE = {
  plane: 'core',
  domain: 'workspace',
  version: 1,
  placement: 'core-only',
  idempotency: 'inherent',
  requiredGrants: [CORE_WORKSPACE_PERSONAL_UPGRADE_CONVERSION_GRANTS.write],
} as const;

/**
 * Served by core-daemon to the launching desktop's proven peer once
 * `personal_organization_upgrade` flips to daemon ownership (CAN-9912 L6):
 * status inspection (with optional terminal-record acknowledgement) and
 * durable personal-to-organization project conversion.
 */
export const CORE_WORKSPACE_PERSONAL_UPGRADE_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.workspace.personalUpgrade.status': defineCanopyInstruction({
      ...BASE,
      params: CoreWorkspacePersonalUpgradeStatusParamsSchema,
      result: CoreWorkspacePersonalUpgradeStatusResultSchema,
      error: CoreWorkspacePersonalUpgradeConversionErrorSchema,
    }),
    'core.workspace.personalUpgrade.convert': defineCanopyInstruction({
      ...BASE,
      params: CoreWorkspacePersonalUpgradeConvertParamsSchema,
      result: CoreWorkspacePersonalUpgradeConvertResultSchema,
      error: CoreWorkspacePersonalUpgradeConversionErrorSchema,
    }),
  });

/**
 * Peer-only host callback schemas for `core.workspace.personalUpgrade.convert`
 * (CAN-9912 L6): core-daemon owns `<data>/personal-organization-upgrade.json`
 * and conversion orchestration, and delegates legacy local project
 * materialization (`createSingle`, `createMulti`) and desktop renderer context
 * switch notification (`notifyContextSwitched`) to Electron main's proven peer
 * with zero host paths on the wire.
 */
export const CoreWorkspacePersonalUpgradeCreateOutcomeSchema =
  z.discriminatedUnion('ok', [
    z.strictObject({
      ok: z.literal(true),
      organizationProjectId: UuidSchema,
      localWorkspaceId: WorkspaceIdSchema,
    }),
    z.strictObject({
      ok: z.literal(false),
      code: z.enum([
        'limit-reached',
        'refused',
        'unavailable',
        'setup-failed',
        'create-failed',
      ]),
      reason: z
        .string()
        .max(CORE_WORKSPACE_PERSONAL_UPGRADE_MAX_REASON_LENGTH)
        .optional(),
      repositories: z.array(z.string().max(512)).max(256).optional(),
      organizationProjectId: UuidSchema.optional(),
    }),
  ]);
export type CoreWorkspacePersonalUpgradeCreateOutcome = z.output<
  typeof CoreWorkspacePersonalUpgradeCreateOutcomeSchema
>;

export const CoreWorkspacePersonalUpgradeHostRequestSchema =
  z.discriminatedUnion('method', [
    z.strictObject({
      requestId: z.string().min(1).max(128),
      deadlineAtMs: z.number().int().positive(),
      method: z.literal('createSingle'),
      accountId: z
        .string()
        .min(1)
        .max(CORE_WORKSPACE_PERSONAL_UPGRADE_MAX_ACCOUNT_ID_LENGTH),
      organizationId: UuidSchema,
      workspaceId: WorkspaceIdSchema,
      workspaceName: z
        .string()
        .min(1)
        .max(CORE_WORKSPACE_PERSONAL_UPGRADE_MAX_NAME_LENGTH),
      creationKey: z.string().min(1).max(128),
      projectId: UuidSchema.optional(),
    }),
    z.strictObject({
      requestId: z.string().min(1).max(128),
      deadlineAtMs: z.number().int().positive(),
      method: z.literal('createMulti'),
      accountId: z
        .string()
        .min(1)
        .max(CORE_WORKSPACE_PERSONAL_UPGRADE_MAX_ACCOUNT_ID_LENGTH),
      organizationId: UuidSchema,
      workspaceId: WorkspaceIdSchema,
      workspaceName: z
        .string()
        .min(1)
        .max(CORE_WORKSPACE_PERSONAL_UPGRADE_MAX_NAME_LENGTH),
    }),
    z.strictObject({
      requestId: z.string().min(1).max(128),
      deadlineAtMs: z.number().int().positive(),
      method: z.literal('notifyContextSwitched'),
      organizationId: UuidSchema,
    }),
  ]);
export type CoreWorkspacePersonalUpgradeHostRequest = z.output<
  typeof CoreWorkspacePersonalUpgradeHostRequestSchema
>;

export const CoreWorkspacePersonalUpgradeHostReplySchema = z.discriminatedUnion(
  'kind',
  [
    z.strictObject({
      requestId: z.string().min(1).max(128),
      kind: z.literal('before-mutation'),
    }),
    z.strictObject({
      requestId: z.string().min(1).max(128),
      kind: z.literal('member-created'),
      projectId: UuidSchema,
    }),
    z.strictObject({
      requestId: z.string().min(1).max(128),
      kind: z.literal('complete'),
      outcome: CoreWorkspacePersonalUpgradeCreateOutcomeSchema,
    }),
    z.strictObject({
      requestId: z.string().min(1).max(128),
      kind: z.literal('notified'),
    }),
    z.strictObject({
      requestId: z.string().min(1).max(128),
      kind: z.literal('error'),
      code: z.enum([
        'account-changed',
        'destination-unavailable',
        'invalid-canopy-json',
        'unavailable',
        'failed',
      ]),
    }),
  ],
);
export type CoreWorkspacePersonalUpgradeHostReply = z.output<
  typeof CoreWorkspacePersonalUpgradeHostReplySchema
>;

export const CoreWorkspacePersonalUpgradeHostRespondParamsSchema =
  z.strictObject({
    reply: CoreWorkspacePersonalUpgradeHostReplySchema,
  });
export type CoreWorkspacePersonalUpgradeHostRespondParams = z.output<
  typeof CoreWorkspacePersonalUpgradeHostRespondParamsSchema
>;

export const CoreWorkspacePersonalUpgradeHostRespondResultSchema =
  z.strictObject({
    ok: z.boolean(),
    errorCode: z
      .enum(['account-changed', 'destination-unavailable', 'not-found'])
      .optional(),
  });
export type CoreWorkspacePersonalUpgradeHostRespondResult = z.output<
  typeof CoreWorkspacePersonalUpgradeHostRespondResultSchema
>;

export const CORE_WORKSPACE_PERSONAL_UPGRADE_HOST_STREAM_DEFINITIONS =
  defineCanopyStreamRegistry('core', {
    'core.workspace.personalUpgrade.hostRequests': defineCanopyStream({
      ...BASE,
      params: z.strictObject({ cursor: z.null().optional() }),
      openResult: z.strictObject({
        subscriptionId: z.string().min(1).max(512),
        acceptedCursor: z.null(),
      }),
      item: CoreWorkspacePersonalUpgradeHostRequestSchema,
      error: CoreWorkspacePersonalUpgradeConversionErrorSchema,
      end: CanopyStreamEndSchema.extend({
        error: CoreWorkspacePersonalUpgradeConversionErrorSchema.nullable(),
      }),
    }),
  });

export const CORE_WORKSPACE_PERSONAL_UPGRADE_HOST_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.workspace.personalUpgrade.hostRespond': defineCanopyInstruction({
      ...BASE,
      idempotency: 'none',
      params: CoreWorkspacePersonalUpgradeHostRespondParamsSchema,
      result: CoreWorkspacePersonalUpgradeHostRespondResultSchema,
      error: CoreWorkspacePersonalUpgradeConversionErrorSchema,
    }),
  });
