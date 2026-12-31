import { z } from 'zod';
import { CanopyQueryRequestMetadataSchema } from '../../common';
import {
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import {
  CanopyErrorPayloadSchema,
  canopyJsonValueSchemaWithin,
  CanopyQueryRetryDirectiveSchema,
} from '../../errors';

/**
 * Local repository reads for the add-repository flow (CAN-9912): the default
 * clone folder under the data root, the repositories already cloned there, a
 * clone destination probe, a checkout's canopy.json, the repository name
 * of a picked or typed folder, whether a folder is
 * already a tracked project, and a project's resolved start page. They read local
 * paths the desktop names, so only the launching desktop's proven peer holds
 * the grant; windows and attached peers never do.
 */
export const CORE_WORKSPACE_LOCAL_REPOSITORY_GRANTS = {
  read: 'core.workspace.localRepository.read',
} as const;

/** The most repositories one default-folder listing returns. */
export const CORE_WORKSPACE_LOCAL_REPOSITORY_LIST_MAX = 2000;

/** The largest canopy.json one config read answers, as UTF-8 JSON. */
export const CORE_WORKSPACE_LOCAL_REPOSITORY_CONFIG_MAX_BYTES = 2 * 1024 * 1024;

/** A checkout's validated canopy.json as it crosses the wire. */
export const CoreWorkspaceLocalRepositoryManifestSchema =
  canopyJsonValueSchemaWithin(CORE_WORKSPACE_LOCAL_REPOSITORY_CONFIG_MAX_BYTES);

/** A path the daemon answers with: a folder the caller named, plus one name. */
const localPath = z.string().min(1).max(8192);

export const CoreWorkspaceLocalRepositorySchema = z.strictObject({
  name: z.string().min(1).max(1024),
  path: localPath,
});
export type CoreWorkspaceLocalRepository = z.output<
  typeof CoreWorkspaceLocalRepositorySchema
>;

export const CoreWorkspaceLocalRepositoryErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z
      .enum([
        'core.workspace.localRepository.invalidPath',
        'core.workspace.localRepository.invalidRemoteUrl',
        'core.workspace.localRepository.invalidConfig',
        'core.workspace.localRepository.configTooLarge',
        'core.workspace.localRepository.conflictingBindings',
        'core.workspace.localRepository.workspaceUnreadable',
        'core.workspace.localRepository.notGitRepository',
        'core.workspace.localRepository.checkFailed',
        'core.workspace.localRepository.checkTimedOut',
      ])
      .optional(),
    retry: CanopyQueryRetryDirectiveSchema,
  });

const EmptyParamsSchema = z.strictObject({
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});

export const CoreWorkspaceLocalRepositoryDefaultDirectoryGetParamsSchema =
  EmptyParamsSchema;
export const CoreWorkspaceLocalRepositoryDefaultDirectoryGetResultSchema =
  z.strictObject({ path: localPath });
export type CoreWorkspaceLocalRepositoryDefaultDirectoryGetResult = z.output<
  typeof CoreWorkspaceLocalRepositoryDefaultDirectoryGetResultSchema
>;

export const CoreWorkspaceLocalRepositoryListParamsSchema = EmptyParamsSchema;
export const CoreWorkspaceLocalRepositoryListResultSchema = z.strictObject({
  repositories: z
    .array(CoreWorkspaceLocalRepositorySchema)
    .max(CORE_WORKSPACE_LOCAL_REPOSITORY_LIST_MAX),
});
export type CoreWorkspaceLocalRepositoryListResult = z.output<
  typeof CoreWorkspaceLocalRepositoryListResultSchema
>;

export const CoreWorkspaceLocalRepositoryCloneDestinationProbeParamsSchema =
  z.strictObject({
    remoteUrl: z.string().max(8192),
    destinationDir: z.string().max(4096),
    _meta: CanopyQueryRequestMetadataSchema.optional(),
  });
export type CoreWorkspaceLocalRepositoryCloneDestinationProbeParams = z.output<
  typeof CoreWorkspaceLocalRepositoryCloneDestinationProbeParamsSchema
>;
export const CoreWorkspaceLocalRepositoryCloneDestinationProbeResultSchema =
  z.strictObject({
    repoName: z.string().min(1).max(1024),
    candidateExists: z.boolean(),
    reusablePath: localPath.nullable(),
  });
export type CoreWorkspaceLocalRepositoryCloneDestinationProbeResult = z.output<
  typeof CoreWorkspaceLocalRepositoryCloneDestinationProbeResultSchema
>;

export const CoreWorkspaceLocalRepositoryConfigReadParamsSchema =
  z.strictObject({
    repoPath: z.string().max(4096),
    _meta: CanopyQueryRequestMetadataSchema.optional(),
  });
export type CoreWorkspaceLocalRepositoryConfigReadParams = z.output<
  typeof CoreWorkspaceLocalRepositoryConfigReadParamsSchema
>;
export const CoreWorkspaceLocalRepositoryConfigReadResultSchema =
  z.strictObject({
    /** The checkout's validated canopy.json; null when it has none. */
    manifest: CoreWorkspaceLocalRepositoryManifestSchema.nullable(),
  });
export type CoreWorkspaceLocalRepositoryConfigReadResult = z.output<
  typeof CoreWorkspaceLocalRepositoryConfigReadResultSchema
>;

/**
 * A folder the person picked (`repo:browse`) or typed (`repo:add-local`):
 * its repository name and path. Without `allowNonGit` a folder that is not a
 * Git checkout is refused; with it, the folder's own name answers.
 */
export const CoreWorkspaceLocalRepositorySelectionResolveParamsSchema =
  z.strictObject({
    repoPath: z.string().max(32768),
    allowNonGit: z.boolean(),
    _meta: CanopyQueryRequestMetadataSchema.optional(),
  });
export type CoreWorkspaceLocalRepositorySelectionResolveParams = z.output<
  typeof CoreWorkspaceLocalRepositorySelectionResolveParamsSchema
>;
/**
 * The path as sent, within the import check's bound; the name is empty for a
 * drive or file system root, as main answered.
 */
export const CoreWorkspaceLocalRepositorySelectionResolveResultSchema =
  z.strictObject({
    name: z.string().max(1024),
    path: z.string().min(1).max(32768),
  });
export type CoreWorkspaceLocalRepositorySelectionResolveResult = z.output<
  typeof CoreWorkspaceLocalRepositorySelectionResolveResultSchema
>;

/** The repository folder the desktop is about to add as a project. */
export const CoreWorkspaceImportCheckParamsSchema = z.strictObject({
  repoPath: z.string().max(32768),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type CoreWorkspaceImportCheckParams = z.output<
  typeof CoreWorkspaceImportCheckParamsSchema
>;

/** An organization project binding, as the sidebar projects it. */
export const CoreWorkspaceLocalRepositoryOwnerSchema = z.strictObject({
  type: z.literal('organization'),
  organizationId: z.string().min(1).max(64),
  projectId: z.string().min(1).max(64),
  instanceId: z.string().min(1).max(64),
  bindingGeneration: z.number().int().min(0),
});

export const CoreWorkspaceImportCheckResultSchema = z.discriminatedUnion(
  'status',
  [
    z.strictObject({ status: z.literal('not-tracked') }),
    z.strictObject({
      status: z.literal('already-tracked'),
      workspaceId: z.string().min(1).max(255),
      /** Null: Personal, including a malformed binding. */
      owner: CoreWorkspaceLocalRepositoryOwnerSchema.nullable(),
    }),
  ],
);
export type CoreWorkspaceImportCheckResult = z.output<
  typeof CoreWorkspaceImportCheckResultSchema
>;

/** A project's start page: a repository file or an http(s) URL. */
export const CoreWorkspaceResolvedStartPageSchema = z.discriminatedUnion(
  'kind',
  [
    z.strictObject({
      kind: z.literal('file'),
      repoId: z
        .string()
        .max(512)
        .regex(/^[A-Za-z0-9_-]+$/)
        .optional(),
      path: z.string().min(1).max(65536),
    }),
    z.strictObject({
      kind: z.literal('url'),
      url: z.string().min(1).max(65536),
    }),
  ],
);

export const CoreWorkspaceStartPageResolveParamsSchema = z.strictObject({
  workspaceId: z.string().min(1).max(255),
  worktreeId: z.string().min(1).max(255).optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type CoreWorkspaceStartPageResolveParams = z.output<
  typeof CoreWorkspaceStartPageResolveParamsSchema
>;
export const CoreWorkspaceStartPageResolveResultSchema = z.strictObject({
  /** Null when the project has no start page. */
  resolved: z
    .strictObject({
      startPage: CoreWorkspaceResolvedStartPageSchema,
      source: z.enum(['cowork', 'local', 'source']),
    })
    .nullable(),
});
export type CoreWorkspaceStartPageResolveResult = z.output<
  typeof CoreWorkspaceStartPageResolveResultSchema
>;

/**
 * Daemon-served local repository reads (CAN-9912). Kept in their own registry
 * so only the daemon composes handlers; desktop and web core dispatchers keep
 * their existing query maps unchanged.
 */
export const CORE_WORKSPACE_LOCAL_REPOSITORY_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.workspace.localRepository.defaultDirectory.get': defineCanopyQuery({
      plane: 'core',
      domain: 'workspace',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_WORKSPACE_LOCAL_REPOSITORY_GRANTS.read],
      params: CoreWorkspaceLocalRepositoryDefaultDirectoryGetParamsSchema,
      result: CoreWorkspaceLocalRepositoryDefaultDirectoryGetResultSchema,
      error: CoreWorkspaceLocalRepositoryErrorSchema,
    }),
    'core.workspace.localRepository.list': defineCanopyQuery({
      plane: 'core',
      domain: 'workspace',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_WORKSPACE_LOCAL_REPOSITORY_GRANTS.read],
      params: CoreWorkspaceLocalRepositoryListParamsSchema,
      result: CoreWorkspaceLocalRepositoryListResultSchema,
      error: CoreWorkspaceLocalRepositoryErrorSchema,
    }),
    'core.workspace.localRepository.cloneDestination.probe': defineCanopyQuery({
      plane: 'core',
      domain: 'workspace',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_WORKSPACE_LOCAL_REPOSITORY_GRANTS.read],
      params: CoreWorkspaceLocalRepositoryCloneDestinationProbeParamsSchema,
      result: CoreWorkspaceLocalRepositoryCloneDestinationProbeResultSchema,
      error: CoreWorkspaceLocalRepositoryErrorSchema,
    }),
    'core.workspace.localRepository.config.read': defineCanopyQuery({
      plane: 'core',
      domain: 'workspace',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_WORKSPACE_LOCAL_REPOSITORY_GRANTS.read],
      params: CoreWorkspaceLocalRepositoryConfigReadParamsSchema,
      result: CoreWorkspaceLocalRepositoryConfigReadResultSchema,
      error: CoreWorkspaceLocalRepositoryErrorSchema,
    }),
    'core.workspace.localRepository.selection.resolve': defineCanopyQuery({
      plane: 'core',
      domain: 'workspace',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_WORKSPACE_LOCAL_REPOSITORY_GRANTS.read],
      params: CoreWorkspaceLocalRepositorySelectionResolveParamsSchema,
      result: CoreWorkspaceLocalRepositorySelectionResolveResultSchema,
      error: CoreWorkspaceLocalRepositoryErrorSchema,
    }),
    'core.workspace.import.check': defineCanopyQuery({
      plane: 'core',
      domain: 'workspace',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_WORKSPACE_LOCAL_REPOSITORY_GRANTS.read],
      params: CoreWorkspaceImportCheckParamsSchema,
      result: CoreWorkspaceImportCheckResultSchema,
      error: CoreWorkspaceLocalRepositoryErrorSchema,
    }),
    'core.workspace.startPage.resolve': defineCanopyQuery({
      plane: 'core',
      domain: 'workspace',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_WORKSPACE_LOCAL_REPOSITORY_GRANTS.read],
      params: CoreWorkspaceStartPageResolveParamsSchema,
      result: CoreWorkspaceStartPageResolveResultSchema,
      error: CoreWorkspaceLocalRepositoryErrorSchema,
    }),
  });
