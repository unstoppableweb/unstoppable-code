import { z } from 'zod';
import { CanopyQueryRequestMetadataSchema } from '../../common';
import {
  gitRemoteEndpoint,
  WorkerGitRemoteEndpointSchema,
  type WorkerGitRemoteEndpoint,
} from '../../worker/git';
import {
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import {
  CanopyErrorPayloadSchema,
  canopyJsonValueSchemaWithin,
  CanopyQueryRetryDirectiveSchema,
} from '../../errors';

export const CORE_WORKSPACE_LOCAL_REPOSITORY_GRANTS = {
  read: 'core.workspace.localRepository.read',
} as const;

export const CORE_WORKSPACE_LOCAL_REPOSITORY_LIST_MAX = 2000;

export const CORE_WORKSPACE_LOCAL_REPOSITORY_CONFIG_MAX_BYTES = 2 * 1024 * 1024;

export const CoreWorkspaceLocalRepositoryManifestSchema =
  canopyJsonValueSchemaWithin(CORE_WORKSPACE_LOCAL_REPOSITORY_CONFIG_MAX_BYTES);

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
    manifest: CoreWorkspaceLocalRepositoryManifestSchema.nullable(),
  });
export type CoreWorkspaceLocalRepositoryConfigReadResult = z.output<
  typeof CoreWorkspaceLocalRepositoryConfigReadResultSchema
>;

export const CORE_WORKSPACE_LOCAL_REPOSITORY_SELECTION_REVISION = 2;

export function isHostedProjectGitHost(host: string): boolean {
  return [
    'github.com',
    'www.github.com',
    'gitlab.com',
    'bitbucket.org',
  ].includes(host.toLowerCase());
}

export function projectOriginEndpoint(
  url: string | null,
): WorkerGitRemoteEndpoint | null {
  if (!url || /[?#\\\s]/.test(url)) return null;
  const remote = /^[a-z][a-z0-9+.-]*:\/\/([^/]*)(.*)$/i.exec(url);
  if (remote) {
    if (!URL.canParse(url)) return null;
    const parsed = new URL(url);
    const [, authority, path] = remote;
    if (
      path.includes('@') &&
      (parsed.protocol !== 'ssh:' || !/^(?:git@)?[\w.-]+$/.test(authority))
    )
      return null;
    if (
      parsed.protocol === 'ssh:' &&
      (/\/(?:\.|%2e){1,2}(?:\/|$)/i.test(path) ||
        (/^\/(?:~|%7e)/i.test(path) && parsed.username !== 'git'))
    )
      return null;
  } else {
    const scp = /^(?:([\w.-]+)@)?([\w.-]+):(.+)$/.exec(url);
    if (
      scp &&
      !scp[3].startsWith('/') &&
      scp[1] !== 'git' &&
      (scp[1] || !isHostedProjectGitHost(scp[2]))
    )
      return null;
    if (url.includes('@') && (!scp || scp[3].includes('@'))) return null;
  }
  return gitRemoteEndpoint(url);
}

export const CoreWorkspaceLocalRepositorySelectionResolveParamsSchema = z
  .strictObject({
    repoPath: z.string().max(32768),
    allowNonGit: z.boolean(),
    includeOrigin: z.literal(true).optional(),
    revision: z
      .literal(CORE_WORKSPACE_LOCAL_REPOSITORY_SELECTION_REVISION)
      .optional(),
    _meta: CanopyQueryRequestMetadataSchema.optional(),
  })
  .refine(
    (params) =>
      !params.includeOrigin ||
      params.revision === CORE_WORKSPACE_LOCAL_REPOSITORY_SELECTION_REVISION,
    {
      message: 'Reading the origin requires the current selection revision.',
    },
  );
export type CoreWorkspaceLocalRepositorySelectionResolveParams = z.output<
  typeof CoreWorkspaceLocalRepositorySelectionResolveParamsSchema
>;
export const CoreWorkspaceLocalRepositorySelectionResolveResultSchema =
  z.strictObject({
    name: z.string().max(1024),
    path: z.string().min(1).max(32768),
    checkoutRoot: z.string().min(1).max(32768).nullish(),
    origin: WorkerGitRemoteEndpointSchema.nullish(),
  });
export type CoreWorkspaceLocalRepositorySelectionResolveResult = z.output<
  typeof CoreWorkspaceLocalRepositorySelectionResolveResultSchema
>;

export const CoreWorkspaceImportCheckParamsSchema = z.strictObject({
  repoPath: z.string().max(32768),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type CoreWorkspaceImportCheckParams = z.output<
  typeof CoreWorkspaceImportCheckParamsSchema
>;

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
      owner: CoreWorkspaceLocalRepositoryOwnerSchema.nullable(),
    }),
  ],
);
export type CoreWorkspaceImportCheckResult = z.output<
  typeof CoreWorkspaceImportCheckResultSchema
>;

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
