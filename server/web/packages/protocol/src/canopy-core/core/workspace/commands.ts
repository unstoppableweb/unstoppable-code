import { z } from 'zod';
import {
  CanopyRequestMetadataSchema,
  CanopyWorkspaceScopeSchema,
} from '../../common';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../../definitions';
import {
  CanopyErrorPayloadSchema,
  CanopyJsonValueSchema,
  CanopyKeyedRetryDirectiveSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../../errors';
import { boundedRecord } from '../../bounded-record';
import { IssueTrackerConnectionSchema } from '../integration/issue-tracker-provider-id';
import { OperationStatusSchema } from '../operation/schemas';
import { CORE_WORKSPACE_REPOSITORY_LIST_MAX_ITEMS } from './guarded-commands';
import {
  CoreCloudRecordSchema,
  CoreWorkspaceEgressAllowedHostsSchema,
  CoreWorkspaceHostPortsSchema,
  CoreWorkspaceSchema,
} from './reads';

const id = z.string().min(1).max(512);
const timestamp = z.iso.datetime({ offset: true });
const revision = z.number().int().nonnegative();
const keyedMeta = CanopyRequestMetadataSchema.extend({ idempotencyKey: id });

export const CORE_WORKSPACE_UPDATE_REQUIRE_KIND_REVISION = 2;
export const CORE_WORKSPACE_UPDATE_ISSUE_TRACKER_REVISION = 3;

export const CoreWorkspaceUpdateParamsSchema = z.strictObject({
  workspaceId: id,
  expectedRevision: revision.optional(),
  requireKind: z.literal('cowork').optional(),
  patch: z
    .strictObject({
      name: z.string().min(1).regex(/\S/).optional(),
      color: z.string().optional(),
      pinned: z.boolean().optional(),
      collapsed: z.boolean().optional(),
      itemSortMode: z.enum(['manual', 'last-updated']).optional(),
      activitySectionOrder: z
        .array(
          z.enum([
            'plugins',
            'summary',
            'changed-files',
            'pull-request',
            'background-processes',
            'plans',
            'pipeline-runs',
            'cost',
            'scripts',
            'hooks',
            'terminals',
            'todo',
            'mcp-servers',
            'notes',
            'prompts',
            'attachments',
            'memory',
          ]),
        )
        .max(17)
        .meta({ uniqueItems: true })
        .optional(),
      alwaysShow: z.boolean().optional(),
      startPage: z
        .union([
          z.strictObject({
            kind: z.literal('file'),
            repoId: z
              .string()
              .regex(/^[A-Za-z0-9_-]+$/)
              .optional(),
            path: z.string().min(1).max(4096).regex(/\S/),
          }),
          z.strictObject({
            kind: z.literal('url'),
            url: z
              .url({ protocol: /^https?$/ })
              .max(4096)
              .meta({ pattern: '^https?://' }),
          }),
          z.strictObject({ kind: z.literal('inherit') }),
          z.null(),
        ])
        .optional(),
      issueTracker: IssueTrackerConnectionSchema.nullable()
        .optional()
        .describe(
          'The issue tracker the project uses; null goes back to Automatic.',
        ),
      hostModeEnabled: z.boolean().optional(),
      hostPorts: CoreWorkspaceHostPortsSchema.optional(),
      egressAllowedHosts: CoreWorkspaceEgressAllowedHostsSchema.optional(),
    })
    .refine((patch) => Object.keys(patch).length > 0, 'Patch is empty.')
    .meta({ minProperties: 1 }),
  _meta: keyedMeta,
});
export type CoreWorkspaceUpdateParams = z.output<
  typeof CoreWorkspaceUpdateParamsSchema
>;

export const CoreWorkspaceUpdateResultSchema = CoreWorkspaceSchema.safeExtend({
  warnings: z.array(z.string()).optional(),
});
export type CoreWorkspaceUpdateResult = z.output<
  typeof CoreWorkspaceUpdateResultSchema
>;

const workspaceErrorCodes = [
  'core.workspace.invalidState',
  'core.workspace.revisionConflict',
  'core.workspace.notFound',
] as const;

const workspaceError = CanopyErrorPayloadSchema.extend({
  code: z.enum(workspaceErrorCodes).optional(),
});

const workspaceUpdateError = CanopyErrorPayloadSchema.extend({
  code: z
    .enum([
      ...workspaceErrorCodes,
      'core.workspace.idempotencyKeyReused',
      'core.workspace.requestInProgress',
      'core.workspace.recoveryRequired',
      'core.workspace.outcomeExpired',
      'core.workspace.configurationUnavailable',
      'core.workspace.readOnly',
    ])
    .optional(),
});

const workspaceCreateError = CanopyErrorPayloadSchema.extend({
  code: z
    .enum([
      ...workspaceErrorCodes,
      'core.workspace.idempotencyKeyReused',
      'core.workspace.requestInProgress',
      'core.workspace.recoveryRequired',
      'core.workspace.outcomeExpired',
    ])
    .optional(),
});

const workspaceKind = z.enum(['single_repo', 'multi_repo', 'cowork']);
const repositoryWorkspaceKind = z.enum(['single_repo', 'multi_repo']);
const nullableText = (max: number): z.ZodNullable<z.ZodString> =>
  z.string().max(max).nullable();

export const CORE_WORKSPACE_CREATE_SCHEMA_REVISION = 2;

export const CORE_WORKSPACE_CREATE_CREATION_TOKEN_REVISION = 3;

export const CoreWorkspaceCreateParamsSchema = z.strictObject({
  name: z.string().min(1).max(512),
  source: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('empty'), workspaceKind }),
    z.strictObject({
      kind: z.literal('local_repository'),
      rootGrantId: id,
      workspaceKind: repositoryWorkspaceKind,
    }),
    z.strictObject({
      kind: z.literal('remote_repositories'),
      repositories: z
        .array(
          z.strictObject({
            remoteUrl: z.string().min(1).max(4096),
            defaultBranch: nullableText(512),
          }),
        )
        .min(1)
        .max(CORE_WORKSPACE_REPOSITORY_LIST_MAX_ITEMS),
      workspaceKind: repositoryWorkspaceKind,
    }),
    z.strictObject({
      kind: z.literal('integration_resources'),
      integrationId: id,
      resourceIds: z
        .array(id)
        .min(1)
        .max(CORE_WORKSPACE_REPOSITORY_LIST_MAX_ITEMS),
      workspaceKind: repositoryWorkspaceKind,
    }),
  ]),
  temporary: z.boolean(),
  ownerOrganizationId: id.optional(),
  firstWorkspaceOnly: z.boolean().optional(),
  blueprintExternalId: id.optional(),
  blueprintContentHash: z.string().min(1).max(512).optional(),
  blueprintSeed: z.enum(['curated', 'shared']).optional(),
  workspaceId: id.optional(),
  creationToken: z.uuid().optional(),
  revision: z
    .literal([
      CORE_WORKSPACE_CREATE_SCHEMA_REVISION,
      CORE_WORKSPACE_CREATE_CREATION_TOKEN_REVISION,
    ])
    .optional(),
  _meta: keyedMeta,
});
export type CoreWorkspaceCreateParams = z.output<
  typeof CoreWorkspaceCreateParamsSchema
>;

export const CoreWorkspaceCreateResultSchema = z.strictObject({
  workspace: z
    .strictObject({
      workspaceId: id,
      name: z.string().min(1).max(512),
      kind: workspaceKind,
      temporary: z.boolean(),
      repositories: z.array(
        z.strictObject({
          repoId: id,
          name: z.string().min(1).max(512),
          remoteUrl: nullableText(4096),
          branch: nullableText(512),
          headSha: z
            .string()
            .regex(/^[a-fA-F0-9]{7,64}$/)
            .nullable(),
        }),
      ),
      settingsRevision: revision.optional(),
      revision: revision.optional(),
      createdAt: timestamp.optional(),
      updatedAt: timestamp.optional(),
      creationToken: z.uuid().optional(),
    })
    .nullable(),
  operation: z
    .strictObject({
      operationId: id,
      state: z.enum([
        'queued',
        'running',
        'waiting',
        'succeeded',
        'failed',
        'cancelled',
      ]),
    })
    .nullable(),
  unresolvedRefs: z.array(z.string()).optional(),
});
export type CoreWorkspaceCreateResult = z.output<
  typeof CoreWorkspaceCreateResultSchema
>;

export const CoreWorkspaceDeleteParamsSchema = z.strictObject({
  workspaceId: id,
  expectedRevision: revision,
  deleteRemoteBranches: z.boolean().optional(),
  mode: z.enum(['delete', 'archive']).optional(),
  _meta: keyedMeta,
});
export type CoreWorkspaceDeleteParams = z.output<
  typeof CoreWorkspaceDeleteParamsSchema
>;

const operationReference = z
  .object({
    operationId: id,
    kind: z.string().regex(/^(core|worker)(\.[a-z][A-Za-z0-9]*){2,}$/),
    status: OperationStatusSchema,
    authorityId: nullableText(512).optional(),
    executionTargetId: nullableText(512).optional(),
    runtimeDelegationId: nullableText(512).optional(),
    parentOperationId: nullableText(512).optional(),
  })
  .catchall(CanopyJsonValueSchema);

export const CoreWorkspaceDeleteResultSchema = operationReference;
export type CoreWorkspaceDeleteResult = z.output<
  typeof CoreWorkspaceDeleteResultSchema
>;

const GIT_URL_PATTERN =
  '^(?:[Hh][Tt][Tt][Pp][Ss]?://|[Ss][Ss][Hh]://|[^\\s/@-][^\\s/@]*@[^\\s/:]+:\\S)';

export const CoreWorkspaceImportParamsSchema = z.strictObject({
  source: z.discriminatedUnion('kind', [
    z.strictObject({
      kind: z.literal('local_picker_selection'),
      selectionId: id,
    }),
    z.strictObject({
      kind: z.literal('git_url'),
      value: z
        .string()
        .min(1)
        .max(4096)
        .regex(new RegExp(GIT_URL_PATTERN))
        .meta({ pattern: GIT_URL_PATTERN }),
    }),
    z.strictObject({ kind: z.literal('provider_project'), value: id }),
  ]),
  name: z.string().min(1).max(256),
  targetId: z.string().nullable().optional(),
  _meta: keyedMeta,
});
export type CoreWorkspaceImportParams = z.output<
  typeof CoreWorkspaceImportParamsSchema
>;

export const CoreWorkspaceImportResultSchema = operationReference;
export type CoreWorkspaceImportResult = z.output<
  typeof CoreWorkspaceImportResultSchema
>;

const branch = z.string().min(1).max(512).regex(/\S/);
const branchName = z
  .string()
  .min(1)
  .max(512)
  .regex(/^\s*[^\s-]/);
const exclusiveWorktreeSources = [
  ['branch', 'existingBranch'],
  ['branch', 'suggestedBranch'],
  ['existingBranch', 'suggestedBranch'],
  ['baseWorktreeId', 'baseBranch'],
  ['baseWorktreeId', 'existingBranch'],
] as const;

export const CORE_WORKTREE_CREATE_SCHEMA_REVISION = 2;

export const CoreWorktreeCreateParamsSchema = z
  .strictObject({
    workspaceId: id,
    branch: branchName.optional(),
    existingBranch: branchName.optional(),
    suggestedBranch: branchName.optional(),
    baseBranch: branch.optional(),
    baseWorktreeId: id.optional(),
    includedRepositoryIds: z
      .array(id)
      .max(256)
      .refine((ids) => new Set(ids).size === ids.length, 'Duplicate id')
      .meta({ uniqueItems: true })
      .optional(),
    sidebarItemGroupId: z
      .string()
      .max(512)
      .regex(/^grp-[a-z0-9][a-z0-9-]*$/)
      .optional(),
    baseHeadSha: z.string().nullable().optional(),
    targetId: z.string().nullable().optional(),
    worktreeId: id.optional(),
    firstChat: z
      .strictObject({
        chatId: id.optional(),
        model: id.optional(),
        modelSelectionMode: z.literal('auto').optional(),
        thinkingLevel: id.nullable().optional(),
        fastMode: z.boolean().optional(),
        pluginSelections: CanopyJsonValueSchema.optional(),
      })
      .optional(),
    firstMessage: z
      .strictObject({ text: z.string().min(1), clientRequestId: id })
      .optional(),
    revision: z.literal(CORE_WORKTREE_CREATE_SCHEMA_REVISION).optional(),
    setup: z.literal('deferred').optional(),
    _meta: keyedMeta,
  })
  .superRefine((params, context) => {
    for (const [first, second] of exclusiveWorktreeSources)
      if (params[first] !== undefined && params[second] !== undefined)
        context.addIssue({
          code: 'custom',
          path: [second],
          message: `${first} and ${second} are mutually exclusive.`,
        });
    if (params.setup !== undefined && params.revision === undefined)
      context.addIssue({
        code: 'custom',
        path: ['setup'],
        message: 'setup requires revision 2.',
      });
  })
  .meta({
    dependentRequired: { setup: ['revision'] },
    allOf: [
      {
        not: {
          anyOf: exclusiveWorktreeSources
            .slice(0, 3)
            .map((pair) => ({ required: [...pair] })),
        },
      },
      {
        not: {
          anyOf: exclusiveWorktreeSources
            .slice(3)
            .map((pair) => ({ required: [...pair] })),
        },
      },
    ],
  });
export type CoreWorktreeCreateParams = z.output<
  typeof CoreWorktreeCreateParamsSchema
>;

export const CORE_WORKTREE_CREATE_UNSERVED_REASONS = [
  'workspace-kind-unserved',
  'base-worktree-unserved',
  'base-ref-unserved',
  'field-unserved',
] as const;
export type CoreWorktreeCreateUnservedReason =
  (typeof CORE_WORKTREE_CREATE_UNSERVED_REASONS)[number];

export const CORE_WORKTREE_CREATE_UNSERVED_FIELDS = [
  'suggestedBranch',
  'sidebarItemGroupId',
  'includedRepositoryIds',
  'baseHeadSha',
  'targetId',
  'firstChat',
  'firstMessage',
  'localSandbox',
  'setup',
] as const;
export type CoreWorktreeCreateUnservedField =
  (typeof CORE_WORKTREE_CREATE_UNSERVED_FIELDS)[number];

export const CoreWorktreeCreateUnservedDetailsSchema = z.union([
  z.strictObject({
    reason: z
      .enum(CORE_WORKTREE_CREATE_UNSERVED_REASONS)
      .exclude(['field-unserved']),
  }),
  z.strictObject({
    reason: z.literal('field-unserved'),
    field: z.enum(CORE_WORKTREE_CREATE_UNSERVED_FIELDS),
  }),
]);
export type CoreWorktreeCreateUnservedDetails = z.output<
  typeof CoreWorktreeCreateUnservedDetailsSchema
>;

export const CoreWorktreeCreateResultSchema = operationReference.extend({
  worktreeId: id.optional(),
  branchName: z.string().min(1).max(512).optional(),
  setupPhase: z.enum(['git-pending', 'git-ready']).optional(),
});
export type CoreWorktreeCreateResult = z.output<
  typeof CoreWorktreeCreateResultSchema
>;

const expectedCreatedAt = z.string().min(1).max(512);

export const CoreWorktreeDeleteParamsSchema = z.strictObject({
  scope: CanopyWorkspaceScopeSchema.optional(),
  worktreeId: id,
  expectedRevision: revision,
  expectedCreatedAt: expectedCreatedAt.optional(),
  force: z.boolean().optional(),
  _meta: keyedMeta,
});
export type CoreWorktreeDeleteParams = z.output<
  typeof CoreWorktreeDeleteParamsSchema
>;

export const CoreWorktreeDeleteResultSchema = operationReference;
export type CoreWorktreeDeleteResult = z.output<
  typeof CoreWorktreeDeleteResultSchema
>;

export const CORE_WORKTREE_UPDATE_HOST_FIELDS_REVISION = 2;

export const CORE_WORKTREE_UPDATE_GROUP_RECONCILE_REVISION = 3;

export const CORE_WORKTREE_UPDATE_ORDER_MAX_ITEMS = 4096;

export const CoreWorktreeUpdateParamsSchema = z.strictObject({
  scope: CanopyWorkspaceScopeSchema.optional(),
  worktreeId: id,
  expectedRevision: revision,
  expectedCreatedAt: expectedCreatedAt.optional(),
  worktreeOrder: z
    .array(id)
    .min(1)
    .max(CORE_WORKTREE_UPDATE_ORDER_MAX_ITEMS)
    .optional(),
  patch: z
    .strictObject({
      label: z.string().max(256).nullable().optional(),
      hidden: z.boolean().optional(),
      pinned: z.boolean().optional(),
      branchGroupingOverride: z
        .enum(['group', 'ungroup'])
        .meta({ enum: ['group', 'ungroup', null] })
        .nullable()
        .optional(),
      trackedBaseBranch: branch.nullable().optional(),
      trackedRepoBaseBranches: boundedRecord(
        z.record(
          z
            .string()
            .regex(/^[A-Za-z0-9_-]{1,512}$/)
            .meta({ type: undefined }),
          branch.nullable(),
        ),
        CORE_WORKSPACE_REPOSITORY_LIST_MAX_ITEMS,
      ).optional(),
      targetId: z.string().nullable().optional(),
    })
    .refine((patch) => Object.keys(patch).length > 0, 'Patch is empty.')
    .meta({ minProperties: 1 }),
  _meta: keyedMeta,
});
export type CoreWorktreeUpdateParams = z.output<
  typeof CoreWorktreeUpdateParamsSchema
>;

export const CORE_WORKTREE_UPDATE_SCHEMA_REVISIONS: Readonly<
  Record<string, number>
> = {
  'core.worktree.update': CORE_WORKTREE_UPDATE_GROUP_RECONCILE_REVISION,
};

export const CoreWorktreeArchiveParamsSchema = z.strictObject({
  scope: CanopyWorkspaceScopeSchema.optional(),
  worktreeId: id,
  expectedRevision: revision,
  expectedCreatedAt: expectedCreatedAt.optional(),
  archived: z.boolean(),
  wake: z.boolean().optional(),
  cancelProvisioning: z.boolean().optional(),
  choice: z.enum(['retry', 'discard', 'cancel', 'wake']).optional(),
  continueArchive: z.literal(true).optional(),
  expectedArchiveAttempt: z
    .number()
    .int()
    .min(1)
    .max(Number.MAX_SAFE_INTEGER)
    .optional(),
});
export type CoreWorktreeArchiveParams = z.output<
  typeof CoreWorktreeArchiveParamsSchema
>;

export const CoreWorktreeCommandResultSchema = z
  .object({
    worktreeId: id,
    workspaceId: id,
    name: z.string().min(1).max(512),
    state: z.enum(['creating', 'ready', 'archived', 'deleting', 'error']),
    revision: revision.optional(),
    baseBranch: id.nullable(),
    branch: id,
    targetId: z.string().nullable().optional(),
    createdAt: z.string(),
    updatedAt: timestamp.optional(),
  })
  .catchall(CanopyJsonValueSchema);
export type CoreWorktreeCommandResult = z.output<
  typeof CoreWorktreeCommandResultSchema
>;

export const CoreWorktreeArchiveResultSchema =
  CoreWorktreeCommandResultSchema.extend({
    pending: z.boolean().optional(),
    retryAfterMs: z.number().int().positive().optional(),
    archive: CoreCloudRecordSchema.nullable().optional(),
  });
export type CoreWorktreeArchiveResult = z.output<
  typeof CoreWorktreeArchiveResultSchema
>;

const WORKTREE_ERROR_CODES = [
  'core.worktree.invalidState',
  'core.worktree.revisionConflict',
  'core.worktree.notFound',
  'core.worktree.idempotencyKeyReused',
  'core.worktree.requestInProgress',
  'core.worktree.recoveryRequired',
  'core.worktree.outcomeExpired',
] as const;
const worktreeError = CanopyErrorPayloadSchema.extend({
  code: z.enum(WORKTREE_ERROR_CODES).optional(),
});
const worktreeCreateError = CanopyErrorPayloadSchema.extend({
  code: z
    .enum([...WORKTREE_ERROR_CODES, 'core.worktree.createAbandoned'])
    .optional(),
});

export const CORE_WORKSPACE_COMMAND_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.workspace.create': defineCanopyInstruction({
      plane: 'core',
      domain: 'workspace',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: ['core.workspace.write'],
      params: CoreWorkspaceCreateParamsSchema,
      result: CoreWorkspaceCreateResultSchema,
      error: workspaceCreateError.extend({
        retry: CanopyKeyedRetryDirectiveSchema,
      }),
    }),
    'core.workspace.delete': defineCanopyInstruction({
      plane: 'core',
      domain: 'workspace',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: ['core.workspace.write'],
      params: CoreWorkspaceDeleteParamsSchema,
      result: CoreWorkspaceDeleteResultSchema,
      error: workspaceError.extend({ retry: CanopyKeyedRetryDirectiveSchema }),
    }),
    'core.worktree.create': defineCanopyInstruction({
      plane: 'core',
      domain: 'worktree',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: ['core.worktree.write'],
      params: CoreWorktreeCreateParamsSchema,
      result: CoreWorktreeCreateResultSchema,
      error: worktreeCreateError.extend({
        retry: CanopyKeyedRetryDirectiveSchema,
      }),
    }),
    'core.worktree.delete': defineCanopyInstruction({
      plane: 'core',
      domain: 'worktree',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: ['core.worktree.write'],
      params: CoreWorktreeDeleteParamsSchema,
      result: CoreWorktreeDeleteResultSchema,
      error: worktreeError.extend({ retry: CanopyKeyedRetryDirectiveSchema }),
    }),
    'core.workspace.update': defineCanopyInstruction({
      plane: 'core',
      domain: 'workspace',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: ['core.workspace.write'],
      params: CoreWorkspaceUpdateParamsSchema,
      result: CoreWorkspaceUpdateResultSchema,
      error: workspaceUpdateError.extend({
        retry: CanopyKeyedRetryDirectiveSchema,
      }),
    }),
    'core.worktree.update': defineCanopyInstruction({
      plane: 'core',
      domain: 'worktree',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: ['core.worktree.write'],
      params: CoreWorktreeUpdateParamsSchema,
      result: CoreWorktreeCommandResultSchema,
      error: worktreeError.extend({ retry: CanopyKeyedRetryDirectiveSchema }),
    }),
    'core.worktree.archive': defineCanopyInstruction({
      plane: 'core',
      domain: 'worktree',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.worktree.write'],
      params: CoreWorktreeArchiveParamsSchema,
      result: CoreWorktreeArchiveResultSchema,
      error: worktreeError.extend({ retry: CanopyQueryRetryDirectiveSchema }),
    }),
  });

export const CORE_WORKSPACE_IMPORT_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.workspace.import': defineCanopyInstruction({
      plane: 'core',
      domain: 'workspace',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: ['core.workspace.write'],
      params: CoreWorkspaceImportParamsSchema,
      result: CoreWorkspaceImportResultSchema,
      error: workspaceCreateError.extend({
        retry: CanopyKeyedRetryDirectiveSchema,
      }),
    }),
  });
