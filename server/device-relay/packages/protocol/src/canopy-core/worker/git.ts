import { z } from 'zod';

import { CanopyWorkspaceScopeSchema } from '../common';
import { defineCanopyQuery, defineCanopyQueryRegistry } from '../definitions';
import {
  CanopyErrorPayloadSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../errors';

export const WORKER_GIT_GRANTS = {
  read: 'worker.git.read',
  write: 'worker.git.write',
  worktreeWrite: 'worker.git.worktree.write',
  bridgeOrigin: 'worker.git.bridgeOrigin',
} as const;

export const WORKER_GIT_COMMAND_ONLY_GRANTS: ReadonlySet<string> = new Set([
  WORKER_GIT_GRANTS.worktreeWrite,
]);

export const WORKER_GIT_DEFAULT_BRANCH_SOURCES = [
  'hint',
  'remote',
  'local-origin-head',
  'stale-hint',
  'conventional',
] as const;

export type WorkerGitDefaultBranchSource =
  (typeof WORKER_GIT_DEFAULT_BRANCH_SOURCES)[number];

export const WORKER_GIT_BRANCH_LIST_SCHEMA_REVISION = 2;
export const WORKER_GIT_BRANCH_LIST_CANCEL = 'worker.git.branch.list.cancel';

export const WORKER_GIT_BRANCH_LIST_ERROR_CODES = [
  'worker.git.branch.invalidScope',
  'worker.git.branch.scopeUnsupported',
  'worker.git.branch.repositoryUnavailable',
] as const;

export const WorkerGitRepositorySelectorSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('checkout') }),
  z.strictObject({ kind: z.literal('reference') }),
]);

export type WorkerGitRepositorySelector = z.output<
  typeof WorkerGitRepositorySelectorSchema
>;

export const WorkerGitBranchListParamsSchema = z.strictObject({
  scope: CanopyWorkspaceScopeSchema,
  repository: WorkerGitRepositorySelectorSchema,
  exactWorktreeBaseBranch: z.literal(true).optional(),
  includeHeadState: z.literal(true).optional(),
  allowRemoteLookup: z.literal(false).optional(),
  recordRemoteDefault: z.literal(true).optional(),
  defaultBranchHint: z
    .strictObject({
      defaultBranch: z.string().min(1),
      resolvedAt: z.iso.datetime(),
    })
    .optional(),
});

export type WorkerGitBranchListParams = z.output<
  typeof WorkerGitBranchListParamsSchema
>;

export const WorkerGitBranchSchema = z.strictObject({
  name: z.string(),
  isRemote: z.boolean(),
  isCurrent: z.boolean(),
  isUsedByWorktree: z.boolean(),
  hasLocalRef: z.boolean(),
  hasRemoteRef: z.boolean(),
});

export type WorkerGitBranch = z.output<typeof WorkerGitBranchSchema>;

export const WorkerGitBranchListResultSchema = z.strictObject({
  branches: z.array(WorkerGitBranchSchema),
  defaultBranch: z.string().nullable(),
  defaultBranchSource: z.enum(WORKER_GIT_DEFAULT_BRANCH_SOURCES).nullable(),
  headUnborn: z.boolean().optional(),
});

export type WorkerGitBranchListResult = z.output<
  typeof WorkerGitBranchListResultSchema
>;

export const WorkerGitBranchListErrorSchema = CanopyErrorPayloadSchema.extend({
  code: z.enum(WORKER_GIT_BRANCH_LIST_ERROR_CODES).optional(),
  retry: CanopyQueryRetryDirectiveSchema,
});

export const WORKER_GIT_QUERY_DEFINITIONS = defineCanopyQueryRegistry(
  'worker',
  {
    'worker.git.branch.list': defineCanopyQuery({
      plane: 'worker',
      domain: 'git',
      version: 1,
      placement: 'target-selectable',
      params: WorkerGitBranchListParamsSchema,
      result: WorkerGitBranchListResultSchema,
      error: WorkerGitBranchListErrorSchema,
      idempotency: 'inherent',
      requiredGrants: ['worker.git.read'],
    }),
  },
);

export const WORKER_GIT_REMOTE_GET_ERROR_CODES = [
  'worker.git.remote.invalidScope',
  'worker.git.remote.repositoryUnavailable',
  'worker.git.remote.notRepository',
] as const;

export const WorkerGitRemoteRepositorySelectorSchema = z.discriminatedUnion(
  'kind',
  [
    z.strictObject({ kind: z.literal('recorded') }),
    z.strictObject({ kind: z.literal('source') }),
  ],
);

export type WorkerGitRemoteRepositorySelector = z.output<
  typeof WorkerGitRemoteRepositorySelectorSchema
>;

export const WorkerGitRemoteGetParamsSchema = z.strictObject({
  scope: CanopyWorkspaceScopeSchema,
  repository: WorkerGitRemoteRepositorySelectorSchema,
});

export type WorkerGitRemoteGetParams = z.output<
  typeof WorkerGitRemoteGetParamsSchema
>;

const NETWORK_GIT_REMOTE_SCHEMES = new Set([
  'ssh',
  'git',
  'http',
  'https',
  'ftp',
  'ftps',
  'git+ssh',
  'ssh+git',
]);

const SCHEME_URL_PREFIX = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//;
const SCHEME_URL_USERINFO = /^[^/?#]*@/;

export function isNetworkGitRemoteUrl(url: string): boolean {
  const scheme = SCHEME_URL_PREFIX.exec(url)?.[1];
  if (scheme !== undefined)
    return (
      NETWORK_GIT_REMOTE_SCHEMES.has(scheme.toLowerCase()) &&
      /^[^/?#:]/.test(
        url.slice(scheme.length + 3).replace(SCHEME_URL_USERINFO, ''),
      )
    );
  if (/^[A-Za-z][A-Za-z0-9+.-]*::/.test(url)) return false;
  const colon = url.indexOf(':');
  const separator = url.search(/[/\\]/);
  if (colon <= 0 || (separator !== -1 && separator < colon)) return false;
  return !/^(?:[A-Za-z]|file):/i.test(url);
}

function withoutGitRemoteUserinfo(url: string): string {
  const scheme = SCHEME_URL_PREFIX.exec(url)?.[1];
  if (scheme !== undefined) {
    const authorityStart = scheme.length + 3;
    return (
      url.slice(0, authorityStart) +
      url.slice(authorityStart).replace(SCHEME_URL_USERINFO, '')
    );
  }
  const separator = url.search(/[/\\]/);
  const head = separator === -1 ? url : url.slice(0, separator);
  const colon = url.lastIndexOf(':');
  const at = colon === -1 ? -1 : head.lastIndexOf('@', colon);
  return at === -1 ? url : url.slice(at + 1);
}

function isCanonicalNetworkGitRemoteUrl(url: string): boolean {
  return isNetworkGitRemoteUrl(url) && withoutGitRemoteUserinfo(url) === url;
}

export const WorkerGitRemoteEndpointSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('network'),
    url: z.string().refine(isCanonicalNetworkGitRemoteUrl, {
      message: 'A local remote URL and remote userinfo stay with the host.',
    }),
  }),
  z.strictObject({ kind: z.literal('local') }),
]);

export type WorkerGitRemoteEndpoint = z.output<
  typeof WorkerGitRemoteEndpointSchema
>;

export function gitRemoteEndpoint(url: string): WorkerGitRemoteEndpoint {
  if (!isNetworkGitRemoteUrl(url)) return { kind: 'local' };
  const anonymous = withoutGitRemoteUserinfo(url);
  return isNetworkGitRemoteUrl(anonymous)
    ? { kind: 'network', url: anonymous }
    : { kind: 'local' };
}

export const WorkerGitRemoteOriginSchema = z.discriminatedUnion('state', [
  z.strictObject({
    state: z.literal('configured'),
    endpoint: WorkerGitRemoteEndpointSchema,
  }),
  z.strictObject({ state: z.literal('absent') }),
]);

export type WorkerGitRemoteOrigin = z.output<
  typeof WorkerGitRemoteOriginSchema
>;

export const WorkerGitRemoteGetResultSchema = z.strictObject({
  origin: WorkerGitRemoteOriginSchema,
});

export type WorkerGitRemoteGetResult = z.output<
  typeof WorkerGitRemoteGetResultSchema
>;

export const WorkerGitRemoteGetErrorSchema = CanopyErrorPayloadSchema.extend({
  code: z.enum(WORKER_GIT_REMOTE_GET_ERROR_CODES).optional(),
  retry: CanopyQueryRetryDirectiveSchema,
});

export const WORKER_GIT_REMOTE_QUERY_DEFINITIONS = defineCanopyQueryRegistry(
  'worker',
  {
    'worker.git.remote.get': defineCanopyQuery({
      plane: 'worker',
      domain: 'git',
      version: 1,
      placement: 'target-selectable',
      params: WorkerGitRemoteGetParamsSchema,
      result: WorkerGitRemoteGetResultSchema,
      error: WorkerGitRemoteGetErrorSchema,
      idempotency: 'inherent',
      requiredGrants: ['worker.git.read'],
    }),
  },
);
