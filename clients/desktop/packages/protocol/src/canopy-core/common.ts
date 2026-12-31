import { z } from 'zod';

import { CanopyGrantNameSchema } from './names';

export const CHAT_CUSTOM_TITLE_MAX_LENGTH = 256;

const BOUNDED_IDENTIFIER_SCHEMA = z.string().min(1).max(512);

export const CanopyWorkspaceScopeSchema = z.strictObject({
  organizationId: BOUNDED_IDENTIFIER_SCHEMA.optional(),
  workspaceId: BOUNDED_IDENTIFIER_SCHEMA.optional(),
  worktreeId: BOUNDED_IDENTIFIER_SCHEMA.optional(),
  chatId: BOUNDED_IDENTIFIER_SCHEMA.optional(),
  operationId: BOUNDED_IDENTIFIER_SCHEMA.optional(),
  executionId: BOUNDED_IDENTIFIER_SCHEMA.optional(),
  repoId: BOUNDED_IDENTIFIER_SCHEMA.optional(),
  authorityId: BOUNDED_IDENTIFIER_SCHEMA.optional(),
  targetId: BOUNDED_IDENTIFIER_SCHEMA.optional(),
});

export type CanopyWorkspaceScope = z.output<typeof CanopyWorkspaceScopeSchema>;

export const CANOPY_IN_PROCESS_WORKER_TARGET_ID = 'in_process_worker';

export const CanopyRequestMetadataSchema = z.strictObject({
  idempotencyKey: z.string().min(1).max(512).optional(),
  deadlineAt: z.iso.datetime({ offset: true }).optional(),
  traceparent: z.string().min(1).max(512).optional(),
  tracestate: z.string().min(1).max(2048).optional(),
  dispatchId: z.string().min(1).max(512).optional(),
  hookExecutionContext: z.string().min(1).max(512).nullable().optional(),
  repositorySelectionPath: z.string().min(1).max(4096).optional(),
  temporaryRepositorySelection: z
    .strictObject({
      grantId: z.uuid(),
      proposedId: z.string().min(1).max(128),
      repos: z
        .array(
          z.strictObject({
            name: z.string().min(1).max(512),
            path: z.string().min(1).max(4096),
          }),
        )
        .min(1)
        .max(200),
    })
    .optional(),
  pluginDefaultsPreimage: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  expectedCloudAccountId: z.string().min(1).max(256).optional(),
  ledgerCallerBinding: z.string().min(2).max(32_768).optional(),
  archivePublication: z
    .strictObject({
      archiveId: z.string().min(1).max(512),
      appManaged: z.boolean(),
      stageId: z.uuid(),
      createdAt: z.string().min(1).max(512),
      revision: z.string().regex(/^[a-f0-9]{64}$/),
      previousRevision: z
        .string()
        .regex(/^[a-f0-9]{64}$/)
        .nullable(),
    })
    .optional(),
  sourceChangeSelection: z.string().min(2).max(2_097_152).optional(),
});

export const CANOPY_HOST_RESERVED_METADATA = [
  'dispatchId',
  'hookExecutionContext',
  'repositorySelectionPath',
  'temporaryRepositorySelection',
  'pluginDefaultsPreimage',
  'expectedCloudAccountId',
  'ledgerCallerBinding',
  'sourceChangeSelection',
  'archivePublication',
] as const;

export const CANOPY_HOST_RESERVED_METADATA_GRANTS: Readonly<
  Record<
    (typeof CANOPY_HOST_RESERVED_METADATA)[number],
    z.output<typeof CanopyGrantNameSchema> | null
  >
> = Object.freeze({
  dispatchId: null,
  hookExecutionContext: null,
  repositorySelectionPath: null,
  temporaryRepositorySelection: 'core.workspace.repository.write',
  pluginDefaultsPreimage: null,
  expectedCloudAccountId: null,
  ledgerCallerBinding: 'core.ledger.host',
  sourceChangeSelection: 'core.workspace.sourceRepo.write',
  archivePublication: 'core.archive.storage',
});

export const CanopyQueryRequestMetadataSchema =
  CanopyRequestMetadataSchema.omit({
    idempotencyKey: true,
    dispatchId: true,
    hookExecutionContext: true,
    repositorySelectionPath: true,
    temporaryRepositorySelection: true,
    pluginDefaultsPreimage: true,
    sourceChangeSelection: true,
    archivePublication: true,
  });

export const CanopyUnkeyedInstructionRequestMetadataSchema =
  CanopyRequestMetadataSchema.omit({
    idempotencyKey: true,
  });

export type CanopyQueryRequestMetadata = z.output<
  typeof CanopyQueryRequestMetadataSchema
>;

export type CanopyRequestMetadata = z.output<
  typeof CanopyRequestMetadataSchema
>;

export const CANOPY_INTERFACE_KINDS = [
  'desktop',
  'portal',
  'cli',
  'http',
  'mcp',
  'daemon',
  'worker',
  'test',
] as const;

export const CANOPY_DAEMON_LEASED_PRINCIPAL_ID = 'local-user';

export const CANOPY_DAEMON_OWNER_PRINCIPAL_ID = 'desktop-owner';

export const CANOPY_CALLER_MAX_GRANTS = 1024;

export const CanopyCallerDescriptorSchema = z.strictObject({
  principalId: BOUNDED_IDENTIFIER_SCHEMA,
  clientInstanceId: BOUNDED_IDENTIFIER_SCHEMA,
  authorityId: BOUNDED_IDENTIFIER_SCHEMA,
  interfaceKind: z.enum(CANOPY_INTERFACE_KINDS),
  grants: z.array(CanopyGrantNameSchema).max(CANOPY_CALLER_MAX_GRANTS),
  dispatchTagPrincipal: BOUNDED_IDENTIFIER_SCHEMA.optional(),
});

export type CanopyCallerDescriptor = z.output<
  typeof CanopyCallerDescriptorSchema
>;

export * from './shared-multi-repo-validation';
