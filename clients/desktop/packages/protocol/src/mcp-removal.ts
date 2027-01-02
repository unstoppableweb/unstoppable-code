import { z } from 'zod';

const deviceServerId = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[a-f0-9-]+$/);
const documentState = z.enum([
  'valid',
  'absent',
  'malformed',
  'unsupported',
  'unreadable',
]);
const removalIdentityCounter = z.string().min(1).max(64).regex(/^\d+$/);
const removalIdentityTimestamp = z
  .string()
  .min(1)
  .max(64)
  .regex(/^-?\d+$/);
export const McpRemovalSourceIdentitySchema = z
  .object({
    device: removalIdentityCounter,
    inode: removalIdentityCounter,
    birth: removalIdentityTimestamp,
    modified: removalIdentityTimestamp,
    size: removalIdentityCounter,
  })
  .strict();

export const McpRemovalRecoverySchema = z.discriminatedUnion('version', [
  z
    .object({
      version: z.literal(1),
      recoveryId: z.string().uuid(),
    })
    .strict(),
  z
    .object({
      version: z.literal(2),
      source: McpRemovalSourceIdentitySchema,
    })
    .strict(),
]);
export type McpRemovalRecovery = z.infer<typeof McpRemovalRecoverySchema>;

export const MCP_REMOVAL_RECEIPT_MAX_BYTES = 128 * 1024;

export const McpRemovalReceiptSchema = z
  .object({
    version: z.literal(1),
    serverId: deviceServerId,
    recoveryId: z.string().uuid(),
    source: McpRemovalSourceIdentitySchema.nullable(),
    configIds: z.array(deviceServerId).max(1024).nullable(),
    custody: z.boolean(),
    credentials: z.boolean(),
    index: z.enum(['pending', 'unresolved', 'complete']),
  })
  .strict()
  .superRefine((receipt, context) => {
    if (
      (!receipt.custody && receipt.credentials) ||
      (!receipt.credentials && receipt.index !== 'pending') ||
      (receipt.configIds &&
        new Set(receipt.configIds).size !== receipt.configIds.length)
    ) {
      context.addIssue({
        code: 'custom',
        message: 'Invalid removal stage order.',
      });
    }
  });
export type McpRemovalReceipt = z.infer<typeof McpRemovalReceiptSchema>;
export type McpRemovalSourceIdentity = z.infer<
  typeof McpRemovalSourceIdentitySchema
>;

const recoveryStage = z
  .object({
    recoveryId: z.string().uuid(),
    custody: z.boolean(),
    credentials: z.boolean(),
    index: z.enum(['pending', 'unresolved', 'complete']),
  })
  .strict();

export const McpRemovalCandidatesRequestSchema = z.object({}).strict();
export const McpRemovalCandidatesResultSchema = z
  .object({
    candidates: z
      .array(
        z
          .object({
            serverId: deviceServerId,
            pendingUninstall: z.boolean(),
          })
          .strict(),
      )
      .max(256),
    incomplete: z.boolean(),
  })
  .strict();
export type McpRemovalCandidatesResult = z.infer<
  typeof McpRemovalCandidatesResultSchema
>;

export const InspectMcpRemovalRequestSchema = z
  .object({
    serverId: deviceServerId,
  })
  .strict();

export const InspectMcpRemovalResultSchema = z
  .object({
    serverId: deviceServerId,
    target: z.enum([...documentState.options, 'unexpected']),
    index: documentState,
    inspectedState: z.string().uuid(),
    scope: z.enum(['preserve-evidence', 'unavailable']),
    recoveries: z.array(recoveryStage).max(128),
  })
  .strict();

export const ForceMcpRemovalRequestSchema = z
  .object({
    serverId: deviceServerId,
    mode: z.literal('preserve-evidence'),
    finishUninstall: z.literal(true).optional(),
    inspectedState: z.string().uuid().optional(),
    recoveryId: z.string().uuid().optional(),
  })
  .strict()
  .refine(
    (value) =>
      (value.inspectedState === undefined) !==
        (value.recoveryId === undefined) &&
      (!value.finishUninstall || value.recoveryId !== undefined),
    { message: 'Supply exactly one inspected state or recovery id.' },
  );

export const ForceMcpRemovalResultSchema = z
  .object({
    serverId: deviceServerId,
    status: z.enum(['refused', 'pending', 'unknown', 'unresolved', 'complete']),
    recoveryId: z.string().uuid().optional(),
    custody: z.boolean(),
    credentials: z.boolean(),
    index: z.enum(['pending', 'unresolved', 'complete']),
    uninstall: z.enum(['complete', 'pending']).optional(),
    code: z
      .enum([
        'authorization_required',
        'state_changed',
        'previous_removal_pending',
        'custody_failed',
        'credentials_failed',
        'index_failed',
        'index_unresolved',
      ])
      .optional(),
  })
  .strict();

export const McpRemovalSavesHeldCauseSchema = z.enum([
  'starting',
  'olderApp',
  'ownerUnreadable',
  'otherOwner',
]);
export type McpRemovalSavesHeldCause = z.infer<
  typeof McpRemovalSavesHeldCauseSchema
>;

export const ForceMcpRemovalWindowResultSchema =
  ForceMcpRemovalResultSchema.extend({
    savesHeld: McpRemovalSavesHeldCauseSchema.optional(),
  });
export type ForceMcpRemovalWindowResult = z.infer<
  typeof ForceMcpRemovalWindowResultSchema
>;

export const ConfirmMcpRemovalCredentialsRequestSchema = z
  .object({
    serverId: deviceServerId,
    recoveryId: z.string().uuid(),
  })
  .strict();

export type ConfirmMcpRemovalCredentialsRequest = z.infer<
  typeof ConfirmMcpRemovalCredentialsRequestSchema
>;

export type InspectMcpRemovalRequest = z.infer<
  typeof InspectMcpRemovalRequestSchema
>;
export type InspectMcpRemovalResult = z.infer<
  typeof InspectMcpRemovalResultSchema
>;
export type ForceMcpRemovalRequest = z.infer<
  typeof ForceMcpRemovalRequestSchema
>;
export type ForceMcpRemovalResult = z.infer<typeof ForceMcpRemovalResultSchema>;
