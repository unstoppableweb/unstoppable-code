import { z } from 'zod';
import { hasHostAbsolutePath, isHostAbsolutePath } from './host-paths';
import { CanopyWorkspaceScopeSchema } from '../../common';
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
import { CORE_WORKSPACE_LOCAL_REPOSITORY_GRANTS } from './local-repositories';
import { IssueTrackerConnectionSchema } from '../integration/issue-tracker-provider-id';
import { InvocableInventorySelectionsSchema } from '../catalog/invocable-inventory';
import { CloudProjectBindingSchema } from '../../../memory-sync/projects';
import { MODEL_LIBRARY_ACCESS_VALUES } from '../../../models/model-library-access';
import {
  CanopyErrorPayloadSchema,
  CanopyQueryRetryDirectiveSchema,
  CanopyJsonValueSchema,
  canopyJsonValueSchemaWithin,
} from '../../errors';

const id = z.string().min(1).max(512);
const timestamp = z.iso.datetime({ offset: true });
const count = z.number().int().nonnegative();
export const CoreCloudJsonValueSchema = canopyJsonValueSchemaWithin(
  16 * 1024 * 1024,
);

export const CoreCloudRecordSchema = z.record(
  z.string(),
  CoreCloudJsonValueSchema,
);

const CLOUD_WORKSPACE_FIELDS = {
  description: z.string().nullable().optional(),
  defaultModelDefinitionId: id.nullable().optional(),
  deletionRetentionDays: count.optional(),
  chatsHome: z.literal(true).optional(),
  retainedChatCount: count.optional(),
  coreSandboxId: id.nullable().optional(),
  repository: CoreCloudRecordSchema.nullable().optional(),
  itemGroups: z.array(CoreCloudRecordSchema).optional(),
  itemGroupsRevision: count.optional(),
  itemGroupingAvailable: z.boolean().optional(),
  modelLibrary: z.enum(MODEL_LIBRARY_ACCESS_VALUES).optional(),
  chats: z.array(CoreCloudRecordSchema).optional(),
};
export const CoreWorkspaceCloudSettingsSchema = z
  .object({
    externalId: id,
    name: z.string(),
    description: z.string().nullable(),
    color: z.string().nullable(),
    defaultModelDefinitionId: id.nullable(),
    deletionRetentionDays: count,
    defaultAgentInstructions: z.string().nullable(),
    defaultPluginSelections: CoreCloudRecordSchema.nullable(),
    defaultPluginSelectionsRevision: count,
    hostModeEnabled: z.boolean(),
    hostPorts: z.array(z.number().int().min(1).max(65535)),
    egressAllowedHosts: z.array(z.string()),
    createdAtMs: z.number(),
    executionKind: z.string().min(1),
    repository: CoreCloudRecordSchema.nullable(),
    defaultPluginSelectionsUnavailable: z
      .array(CoreCloudRecordSchema)
      .optional(),
  })
  .catchall(CoreCloudJsonValueSchema);

const HOST_PATH_EXEMPT: ReadonlySet<string> = new Set([
  'workspaceId',
  'name',
  'description',
  'repository',
  'itemGroups',
  'chats',
  'cloudSettings',
]);

export const CORE_WORKSPACE_ACTIVITY_SECTION_IDS = [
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
] as const;

const CoreWorkspaceActivitySectionOrderSchema = z
  .array(z.enum(CORE_WORKSPACE_ACTIVITY_SECTION_IDS))
  .max(CORE_WORKSPACE_ACTIVITY_SECTION_IDS.length)
  .refine((ids) => new Set(ids).size === ids.length, 'Duplicate section id');

function isPortableRelativePath(path: string): boolean {
  return (
    !isHostAbsolutePath(path) &&
    !path.includes('\\') &&
    !/^[A-Za-z]:/.test(path) &&
    path
      .split('/')
      .every((segment) => segment !== '' && segment !== '.' && segment !== '..')
  );
}

export const CoreWorkspaceHostPortsSchema = z
  .array(z.number().int().min(1).max(65535))
  .max(64)
  .nullable();
export const CoreWorkspaceEgressAllowedHostsSchema = z
  .array(z.string().max(4096))
  .max(64);

const CoreWorkspaceStartPageSchema = z.union([
  z.strictObject({
    kind: z.literal('file'),
    repoId: z
      .string()
      .regex(/^[A-Za-z0-9_-]+$/)
      .optional(),
    path: z
      .string()
      .min(1)
      .max(4096)
      .regex(/\S/)
      .refine(isPortableRelativePath, 'Not a portable relative path'),
  }),
  z.strictObject({
    kind: z.literal('url'),
    url: z
      .url({ protocol: /^https?$/ })
      .max(4096)
      .refine((url) => /^https?:\/\/\S*$/.test(url), 'Not an http(s) URL'),
  }),
  z.strictObject({ kind: z.literal('inherit') }),
  z.null(),
]);

export const CoreWorkspaceSchema = z
  .object({
    workspaceId: id,
    name: z.string().min(1),
    kind: z.enum(['git', 'cowork']),
    ownerOrganizationId: id.nullable().optional(),
    revision: z.number().int().nonnegative().optional(),
    createdAt: timestamp.optional(),
    updatedAt: timestamp.optional(),
    repositorySources: z.array(
      z
        .object({
          repoId: id,
          remoteUrl: z.string().min(1).max(4096),
          defaultBranch: id.optional(),
        })
        .catchall(CanopyJsonValueSchema),
    ),
    settings: z.object({}).catchall(CanopyJsonValueSchema),
    color: z
      .string()
      .regex(/^#[0-9A-Fa-f]{6}$/)
      .optional(),
    pinned: z.boolean().optional(),
    collapsed: z.boolean().optional(),
    itemSortMode: z.enum(['manual', 'last-updated']).optional(),
    activitySectionOrder: CoreWorkspaceActivitySectionOrderSchema.optional(),
    alwaysShow: z.boolean().optional(),
    startPage: CoreWorkspaceStartPageSchema.optional(),
    issueTracker: IssueTrackerConnectionSchema.nullable()
      .optional()
      .describe(
        "The issue tracker chosen for the project itself; null when it is Automatic. An organization's project ignores it.",
      ),
    hostModeEnabled: z.boolean().optional(),
    hostPorts: CoreWorkspaceHostPortsSchema.optional(),
    egressAllowedHosts: CoreWorkspaceEgressAllowedHostsSchema.optional(),
    ...CLOUD_WORKSPACE_FIELDS,
    cloudSettings: CoreWorkspaceCloudSettingsSchema.optional(),
  })
  .catchall(CanopyJsonValueSchema)
  .refine(
    (value) =>
      !Object.entries(value).some(
        ([key, field]) =>
          !HOST_PATH_EXEMPT.has(key) && hasHostAbsolutePath(field),
      ),
    'Canonical results cannot contain host paths',
  );
export type CoreWorkspace = z.output<typeof CoreWorkspaceSchema>;

export const CoreWorkspaceListParamsSchema = z.strictObject({
  scope: CanopyWorkspaceScopeSchema.optional(),
  pageSize: z.number().int().min(1).max(500).default(100).optional(),
  cursor: z.string().min(1).max(2048).optional(),
});
export const CORE_WORKSPACE_GET_SCHEMA_REVISION = 2;
export const CoreWorkspaceGetParamsSchema = z.strictObject({
  scope: CanopyWorkspaceScopeSchema.optional(),
  workspaceId: id,
  revision: z.literal(CORE_WORKSPACE_GET_SCHEMA_REVISION).optional(),
});
export const CoreWorkspaceListResultSchema = z
  .object({
    items: z.array(CoreWorkspaceSchema).max(500),
    nextCursor: z.string().max(2048).nullable(),
    collectionRevision: z.number().int().nonnegative().optional(),
    realtimeCursor: CanopyStreamCursorSchema.optional(),
    cloudChatSharingEnabled: z.boolean().optional(),
  })
  .catchall(CanopyJsonValueSchema);
export const CoreWorkspaceGetResultSchema = CoreWorkspaceSchema;
export const CoreWorkspaceDriftSummaryGetParamsSchema = z.strictObject({
  workspaceId: id,
  worktreeId: id,
});
export const CoreWorkspaceDriftSummaryGetResultSchema = z.strictObject({
  hasDrift: z.boolean(),
  blockingIssueCount: count,
  warningIssueCount: count,
});
export type CoreWorkspaceDriftSummaryGetParams = z.output<
  typeof CoreWorkspaceDriftSummaryGetParamsSchema
>;
export type CoreWorkspaceDriftSummaryGetResult = z.output<
  typeof CoreWorkspaceDriftSummaryGetResultSchema
>;
export const CoreWorkspaceErrorSchema = CanopyErrorPayloadSchema.extend({
  code: z
    .enum([
      'core.workspace.invalidState',
      'core.workspace.revisionConflict',
      'core.workspace.notFound',
    ])
    .optional(),
  retry: CanopyQueryRetryDirectiveSchema,
});

export const CORE_WORKSPACE_DRIFT_QUERY_DEFINITIONS = defineCanopyQueryRegistry(
  'core',
  {
    'core.workspace.drift.summary.get': defineCanopyQuery({
      plane: 'core',
      domain: 'workspace',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.workspace.read'],
      params: CoreWorkspaceDriftSummaryGetParamsSchema,
      result: CoreWorkspaceDriftSummaryGetResultSchema,
      error: CoreWorkspaceErrorSchema,
    }),
  },
);

export const CoreWorkspaceReferenceRepoStatusSchema = z.strictObject({
  referenceRepoPath: z.string(),
  shadowPath: z.string().optional(),
  healthy: z.boolean(),
  warnings: z.array(
    z.strictObject({
      code: z.literal('shadow-sync-failed'),
      message: z.string(),
    }),
  ),
  lastCheckedAt: z.string(),
  remoteUrl: z.string().optional(),
  defaultBranch: z.string().optional(),
  didAutoPull: z.boolean().optional(),
});
export type CoreWorkspaceReferenceRepoStatus = z.output<
  typeof CoreWorkspaceReferenceRepoStatusSchema
>;
const settingsJson = canopyJsonValueSchemaWithin(4 * 1024 * 1024);
const workspaceIds = z.array(id).max(4096);
export const CoreWorkspaceSettingsGetResultSchema = z.strictObject({
  manifest: settingsJson,
  localConfig: settingsJson,
  effectiveRepos: z.array(settingsJson),
  sourceRepoPath: z.string().optional(),
  referenceRepoPath: z.string().optional(),
  referenceRepoStatus:
    CoreWorkspaceReferenceRepoStatusSchema.nullable().optional(),
  suppressedManifestRepos: z.array(settingsJson),
  unresolvedManifestRepoIds: z.array(z.string()),
  driftIssues: z.array(settingsJson),
  driftTargetPath: z.string(),
  driftWorktreeId: id.optional(),
});
export type CoreWorkspaceSettingsGetResult = z.output<
  typeof CoreWorkspaceSettingsGetResultSchema
>;
export const CoreWorkspaceReferenceRepoStatusEventsItemSchema = z.strictObject({
  workspaceId: id,
  status: CoreWorkspaceReferenceRepoStatusSchema.nullable(),
  didUpdateReferenceRepo: z.boolean(),
});
export type CoreWorkspaceReferenceRepoStatusEventsItem = z.output<
  typeof CoreWorkspaceReferenceRepoStatusEventsItemSchema
>;
const referenceRepo = {
  plane: 'core',
  domain: 'workspace',
  version: 1,
  placement: 'core-only',
  error: CanopyErrorPayloadSchema.omit({ code: true }),
} as const;

export const CORE_WORKSPACE_BASELINE_FILE_INDEX_PAGE_FILES = 25_000;
const hostPath = z.string().min(1).max(4_096);
const pathName = z.string().max(4_096);
const fileIndexRepo = z.strictObject({
  repoId: id,
  repoName: pathName,
  absolutePath: hostPath,
  rootKind: z.enum(['git-repo', 'workspace-root']),
  files: z
    .array(
      z.strictObject({
        relativePath: hostPath,
        filename: pathName,
        absolutePath: hostPath,
        isIgnored: z.boolean(),
      }),
    )
    .max(CORE_WORKSPACE_BASELINE_FILE_INDEX_PAGE_FILES),
});
export const CoreWorkspaceBaselineFileIndexGetResultSchema = z.strictObject({
  repos: z.array(fileIndexRepo).max(256),
  nextCursor: id.nullable(),
});
export type CoreWorkspaceBaselineFileIndexGetResult = z.output<
  typeof CoreWorkspaceBaselineFileIndexGetResultSchema
>;
export const CoreWorkspaceCoworkFileIndexGetResultSchema = z.strictObject({
  repos: z
    .array(
      fileIndexRepo.extend({
        repoId: z.literal('cowork'),
        rootKind: z.literal('standalone'),
      }),
    )
    .length(1),
  nextCursor: id.nullable(),
});
export type CoreWorkspaceCoworkFileIndexGetResult = z.output<
  typeof CoreWorkspaceCoworkFileIndexGetResultSchema
>;
export const CORE_WORKSPACE_PROJECT_FACTS_MAX_IDS = 2000;
export const CoreWorkspaceProjectFactsEntrySchema = z.strictObject({
  cloudBinding: CloudProjectBindingSchema.nullable(),
  repositoryRemotes: z.array(z.string().min(1).max(4_096).nullable()).max(1024),
});
export type CoreWorkspaceProjectFactsEntry = z.output<
  typeof CoreWorkspaceProjectFactsEntrySchema
>;
export const CoreWorkspaceProjectFactsReadParamsSchema = z.strictObject({
  workspaceIds: z.array(id).max(CORE_WORKSPACE_PROJECT_FACTS_MAX_IDS),
});
export type CoreWorkspaceProjectFactsReadParams = z.output<
  typeof CoreWorkspaceProjectFactsReadParamsSchema
>;
export const CoreWorkspaceProjectFactsReadResultSchema = z.strictObject({
  facts: z.record(id, CoreWorkspaceProjectFactsEntrySchema),
});
export type CoreWorkspaceProjectFactsReadResult = z.output<
  typeof CoreWorkspaceProjectFactsReadResultSchema
>;
export const HomeDiscoveryTargetSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('worktree'),
    worktreeId: id,
    repoId: id.optional(),
  }),
  z.strictObject({
    kind: z.literal('cowork'),
  }),
  z.strictObject({
    kind: z.literal('baseline'),
    repoId: id.optional(),
  }),
]);
export type CoreWorkspaceHomeDiscoveryTarget = z.output<
  typeof HomeDiscoveryTargetSchema
>;
export const HomeEnvironmentSlashCommandSchema = z.strictObject({
  name: z.string().min(1).max(2_048),
  description: z.string().max(16_384),
  argumentHint: z.string().max(4_096).optional(),
  displayName: z.string().max(2_048).optional(),
  insertText: z.string().max(4_096).optional(),
});
export type CoreWorkspaceHomeEnvironmentSlashCommand = z.output<
  typeof HomeEnvironmentSlashCommandSchema
>;
export const HomeEnvironmentMcpServerStatusSchema = z.strictObject({
  name: z.string().min(1).max(1_024),
  status: z.enum(['connected', 'failed', 'needs-auth', 'pending', 'disabled']),
  serverInfo: z
    .strictObject({
      name: z.string().max(1_024),
      version: z.string().max(256),
    })
    .optional(),
  error: z.string().max(8_192).optional(),
  scope: z.string().max(256).optional(),
  tools: z
    .array(
      z.strictObject({
        name: z.string().min(1).max(1_024),
        description: z.string().max(16_384).optional(),
      }),
    )
    .max(4_096)
    .optional(),
});
export type CoreWorkspaceHomeEnvironmentMcpServerStatus = z.output<
  typeof HomeEnvironmentMcpServerStatusSchema
>;
export const HomeEnvironmentSkippedModSchema = z.strictObject({
  pluginId: z.string().min(1).max(512),
  reason: z.enum([
    'not-admitted',
    'digest-changed',
    'kill-switch',
    'authority-unreadable',
    'inspection-failed',
    'install-list-unreadable',
    'projection-failed',
  ]),
});
export type CoreWorkspaceHomeEnvironmentSkippedMod = z.output<
  typeof HomeEnvironmentSkippedModSchema
>;
export const HomeEnvironmentDiscoverySchema = z.strictObject({
  slashCommands: z.array(HomeEnvironmentSlashCommandSchema).max(4_096),
  mcpServers: z.array(HomeEnvironmentMcpServerStatusSchema).max(1_024),
  discoveredAt: timestamp,
  providerType: z.enum(['claude', 'codex', 'ollama']).optional(),
  skippedMods: z.array(HomeEnvironmentSkippedModSchema).max(512).optional(),
});
export type CoreWorkspaceHomeEnvironmentDiscovery = z.output<
  typeof HomeEnvironmentDiscoverySchema
>;
export const CORE_WORKSPACE_HOME_ENVIRONMENT_DISCOVER_CANCEL =
  'core.workspace.homeEnvironment.discover.cancel';
export const CORE_WORKSPACE_WORKTREE_ENVIRONMENT_DISCOVER_CANCEL =
  'core.workspace.worktreeEnvironment.discover.cancel';
export const CoreWorkspaceHomeEnvironmentDiscoverParamsSchema = z.strictObject({
  workspaceId: id,
  target: HomeDiscoveryTargetSchema,
  providerType: z.enum(['claude', 'codex']).optional(),
  pluginSelections: InvocableInventorySelectionsSchema.optional(),
  force: z.boolean().optional(),
});
export type CoreWorkspaceHomeEnvironmentDiscoverParams = z.output<
  typeof CoreWorkspaceHomeEnvironmentDiscoverParamsSchema
>;
export const CoreWorkspaceHomeEnvironmentDiscoverResultSchema = z.strictObject({
  discovery: HomeEnvironmentDiscoverySchema.nullable(),
});
export type CoreWorkspaceHomeEnvironmentDiscoverResult = z.output<
  typeof CoreWorkspaceHomeEnvironmentDiscoverResultSchema
>;
export const CoreWorkspaceWorktreeEnvironmentDiscoverParamsSchema =
  z.strictObject({
    workspaceId: id,
    worktreeId: id,
    chatId: id.optional(),
    providerType: z.enum(['claude', 'codex', 'ollama']).optional(),
    selectedRepoId: id.optional(),
    pluginSelections: InvocableInventorySelectionsSchema.optional(),
  });
export type CoreWorkspaceWorktreeEnvironmentDiscoverParams = z.output<
  typeof CoreWorkspaceWorktreeEnvironmentDiscoverParamsSchema
>;
export const CoreWorkspaceWorktreeEnvironmentDiscoverResultSchema =
  z.strictObject({
    discovery: HomeEnvironmentDiscoverySchema.nullable(),
  });
export type CoreWorkspaceWorktreeEnvironmentDiscoverResult = z.output<
  typeof CoreWorkspaceWorktreeEnvironmentDiscoverResultSchema
>;
export const CORE_WORKSPACE_SETTINGS_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.workspace.settings.get': defineCanopyQuery({
      ...referenceRepo,
      idempotency: 'inherent',
      requiredGrants: [CORE_WORKSPACE_LOCAL_REPOSITORY_GRANTS.read],
      params: z.strictObject({ workspaceId: id, worktreeId: id.optional() }),
      result: CoreWorkspaceSettingsGetResultSchema,
    }),
    'core.workspace.baselineFileIndex.get': defineCanopyQuery({
      ...referenceRepo,
      idempotency: 'inherent',
      requiredGrants: [CORE_WORKSPACE_LOCAL_REPOSITORY_GRANTS.read],
      params: z.strictObject({
        workspaceId: id,
        repoId: id.optional(),
        force: z.boolean().optional(),
        cursor: id.optional(),
      }),
      result: CoreWorkspaceBaselineFileIndexGetResultSchema,
    }),
    'core.workspace.coworkFileIndex.get': defineCanopyQuery({
      ...referenceRepo,
      idempotency: 'inherent',
      requiredGrants: [CORE_WORKSPACE_LOCAL_REPOSITORY_GRANTS.read],
      params: z.strictObject({ workspaceId: id, cursor: id.optional() }),
      result: CoreWorkspaceCoworkFileIndexGetResultSchema,
    }),
    'core.workspace.projectFacts.read': defineCanopyQuery({
      ...referenceRepo,
      idempotency: 'inherent',
      requiredGrants: [CORE_WORKSPACE_LOCAL_REPOSITORY_GRANTS.read],
      params: CoreWorkspaceProjectFactsReadParamsSchema,
      result: CoreWorkspaceProjectFactsReadResultSchema,
    }),
    'core.workspace.homeEnvironment.discover': defineCanopyQuery({
      ...referenceRepo,
      idempotency: 'inherent',
      requiredGrants: [CORE_WORKSPACE_LOCAL_REPOSITORY_GRANTS.read],
      params: CoreWorkspaceHomeEnvironmentDiscoverParamsSchema,
      result: CoreWorkspaceHomeEnvironmentDiscoverResultSchema,
    }),
    'core.workspace.worktreeEnvironment.discover': defineCanopyQuery({
      ...referenceRepo,
      idempotency: 'inherent',
      requiredGrants: [CORE_WORKSPACE_LOCAL_REPOSITORY_GRANTS.read],
      params: CoreWorkspaceWorktreeEnvironmentDiscoverParamsSchema,
      result: CoreWorkspaceWorktreeEnvironmentDiscoverResultSchema,
    }),
  });
export const CORE_WORKSPACE_REFERENCE_REPO_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.workspace.referenceRepo.refresh': defineCanopyInstruction({
      ...referenceRepo,
      idempotency: 'inherent',
      requiredGrants: [CORE_WORKSPACE_LOCAL_REPOSITORY_GRANTS.read],
      params: z.strictObject({ workspaceId: id, force: z.boolean() }),
      result: z.strictObject({}),
    }),
    'core.workspace.referenceRepo.tracked.sync': defineCanopyInstruction({
      ...referenceRepo,
      idempotency: 'inherent',
      requiredGrants: [CORE_WORKSPACE_LOCAL_REPOSITORY_GRANTS.read],
      params: z.strictObject({
        workspaceIds,
        preserveWorkspaceIds: workspaceIds,
      }),
      result: z.strictObject({}),
    }),
  });
export const CORE_WORKSPACE_REFERENCE_REPO_STREAM_DEFINITIONS =
  defineCanopyStreamRegistry('core', {
    'core.workspace.referenceRepo.status.events': defineCanopyStream({
      ...referenceRepo,
      idempotency: 'inherent',
      requiredGrants: [CORE_WORKSPACE_LOCAL_REPOSITORY_GRANTS.read],
      params: z.strictObject({
        cursor: CanopyStreamCursorSchema.nullable().optional(),
      }),
      openResult: z.strictObject({
        subscriptionId: id,
        acceptedCursor: CanopyStreamCursorSchema.nullable(),
      }),
      item: CoreWorkspaceReferenceRepoStatusEventsItemSchema,
      end: CanopyStreamEndSchema.extend({
        error: referenceRepo.error.nullable(),
      }),
    }),
  });
