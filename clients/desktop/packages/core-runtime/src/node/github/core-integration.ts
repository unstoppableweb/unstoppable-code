import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  GITHUB_CLI_ENVIRONMENT_VARIABLES,
  GITHUB_CLI_INTEGRATION_ID,
  GITHUB_INTEGRATION_ID,
  LINEAR_INTEGRATION_ID,
  type CanopyInstructionHandler,
  type CanopyQueryHandler,
  type CanopyWorkspaceScope,
  type CoreIntegration,
  type CoreIntegrationGitHubCli,
  type CoreIntegrationGitHubCliStatusReadParams,
  type CoreIntegrationGitHubCliStatusReadResult,
  type CoreIntegrationCredentialValidateResult,
  type CoreIntegrationGitHubCredential,
  type CoreIntegrationLinearCredential,
  type CoreIntegrationListResult,
  type CoreIntegrationResourceGetResult,
  type CoreIntegrationResourceListParams,
  type CoreIntegrationResourceListResult,
} from '@canopy/protocol/canopy-core';
import type {
  LinearIssuePreviewRequest,
  LinearIssuePreviewResult,
  LinearTeamKeysResult,
} from '@canopy/protocol/reference-previews';
import {
  CanopyOperationError,
  canopyCancelledError,
} from '../../runtime/errors';
import type { CanopyHandlerContext } from '../../runtime/types';
import {
  parseGitHubCliStatusOutput,
  type GitHubCliObservation,
  type GitHubCliStatusRun,
} from './github-cli-status';
import { createContinuations, gitHubFailure } from './github-errors';
import {
  GITHUB_REPOSITORY_PERMISSIONS,
  type GitHubRepositorySnapshot,
  type GitHubRequestHandle,
} from './request-handle';

export interface CoreIntegrationHost {
  readonly authorityId: string;
  readonly targetId?: string;
  readonly github: GitHubRequestHandle;
  observeGitHubCli(options: {
    readonly signal: AbortSignal;
  }): Promise<GitHubCliObservation>;
  readonly sourceRepository: GitHubRepositoryTarget | null;
  starRepository(
    target: GitHubRepositoryTarget,
    options: { readonly signal: AbortSignal },
  ): Promise<GitHubCliStarOutcome>;
  readonly linear?: LinearIntegrationPort;
  readonly cloudAccount?: CloudAccountCredentialPort;
  readonly modelGateway?: ModelGatewayCredentialPort;
}

export interface CoreIntegrationReadHost {
  readonly authorityId: string;
  readonly targetId?: string;
  readonly github: Pick<GitHubRequestHandle, 'describe' | 'listRepositories'>;
  observeGitHubCli: CoreIntegrationHost['observeGitHubCli'];
  readonly linear?: LinearIntegrationReadPort;
}

export type LinearIntegrationReadPort = Omit<LinearIntegrationPort, 'validate'>;

export type CredentialProbeOutcome =
  | {
      readonly kind: 'verdict';
      readonly verdict: CoreIntegrationCredentialValidateResult;
    }
  | { readonly kind: 'storage-unavailable'; readonly cause: unknown }
  | { readonly kind: 'outside-account-policy'; readonly cause: unknown }
  | { readonly kind: 'not-configured'; readonly cause: unknown };

export interface CloudAccountCredentialPort {
  validate(
    secret: string | undefined,
    options: { readonly signal: AbortSignal },
  ): Promise<CredentialProbeOutcome>;
}

export interface ModelGatewayCredentialPort {
  validate(
    input: {
      readonly organizationId: string;
      readonly baseUrl: string;
      readonly secret: string;
      readonly gatewayId?: string;
    },
    options: { readonly signal: AbortSignal },
  ): Promise<CredentialProbeOutcome>;
}

export interface LinearIntegrationPort {
  readCredentialState(): Promise<'stored' | 'absent' | 'unreadable'>;
  readCurrentScope(): Promise<string | null>;
  readTeamKeys(options: {
    readonly signal: AbortSignal;
  }): Promise<LinearTeamKeysResult>;
  readIssue(
    request: LinearIssuePreviewRequest,
    options: { readonly signal: AbortSignal },
  ): Promise<LinearIssuePreviewResult>;
  validate(
    secret: string,
    options: { readonly signal: AbortSignal },
  ): Promise<CoreIntegrationCredentialValidateResult>;
}

export interface GitHubRepositoryTarget {
  readonly owner: string;
  readonly repo: string;
}

export type GitHubCliStarOutcome =
  | { readonly kind: 'starred' }
  | { readonly kind: 'not-installed' }
  | { readonly kind: 'not-authenticated' }
  | { readonly kind: 'failed'; readonly detail: string };

export interface CoreIntegrationHandlers {
  'core.integration.get': CanopyQueryHandler<
    'core.integration.get',
    CanopyHandlerContext
  >;
  'core.integration.list': CanopyQueryHandler<
    'core.integration.list',
    CanopyHandlerContext
  >;
  'core.integration.resource.list': CanopyQueryHandler<
    'core.integration.resource.list',
    CanopyHandlerContext
  >;
  'core.integration.resource.get': CanopyQueryHandler<
    'core.integration.resource.get',
    CanopyHandlerContext
  >;
}

export interface CoreIntegrationInstructionHandlers {
  'core.integration.sourceRepository.star': CanopyInstructionHandler<
    'core.integration.sourceRepository.star',
    CanopyHandlerContext
  >;
  'core.integration.credential.validate': CanopyInstructionHandler<
    'core.integration.credential.validate',
    CanopyHandlerContext
  >;
}

const CONNECTION_IDS = [GITHUB_INTEGRATION_ID, GITHUB_CLI_INTEGRATION_ID];
const DEFAULT_PAGE_SIZE = 100;

interface Connection {
  readonly integrationId: string;
  readonly kind: string;
  readonly accountLabel: string;
  readonly state: CoreIntegration['state'];
  readonly capabilities: string[];
  readonly githubCredential?: CoreIntegrationGitHubCredential;
  readonly githubCli?: CoreIntegrationGitHubCli;
  readonly linearCredential?: CoreIntegrationLinearCredential;
}

const ENVIRONMENT_VARIABLES: ReadonlySet<string> = new Set(
  GITHUB_CLI_ENVIRONMENT_VARIABLES,
);

function environmentVariable(
  tokenSource: string,
): CoreIntegrationGitHubCli['environmentVariable'] {
  return (
    GITHUB_CLI_ENVIRONMENT_VARIABLES.find((name) => name === tokenSource) ??
    null
  );
}

function tokenSourceKind(
  tokenSource: string,
): NonNullable<CoreIntegrationGitHubCli['tokenSourceKind']> {
  if (tokenSource === 'keyring') return 'keyring';
  if (ENVIRONMENT_VARIABLES.has(tokenSource)) return 'environment';
  if (
    tokenSource === 'oauth_token' ||
    /(?:^|[\\/])hosts\.yml$/.test(tokenSource)
  )
    return 'config-file';
  return 'other';
}

function hostReadFailed(error: unknown): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'internal',
      message: 'The host could not read its credential state.',
      retry: { kind: 'never' },
    },
    error,
  );
}

async function readGitHub(host: CoreIntegrationReadHost): Promise<Connection> {
  let description: Awaited<ReturnType<GitHubRequestHandle['describe']>>;
  try {
    description = await host.github.describe();
  } catch (error) {
    throw hostReadFailed(error);
  }
  const { tokenSource, storedCredential } = description;
  const connected = tokenSource !== 'none';
  return {
    integrationId: GITHUB_INTEGRATION_ID,
    kind: 'github',
    accountLabel: '',
    state: connected
      ? 'connected'
      : storedCredential === 'storage-unavailable' ||
          storedCredential === 'unreadable'
        ? 'error'
        : 'disconnected',
    capabilities: connected ? ['pull-requests', 'repositories'] : [],
    githubCredential: { tokenSource, storedCredential },
  };
}

function githubCliConnection(
  state: CoreIntegration['state'],
  githubCli: CoreIntegrationGitHubCli,
): Connection {
  return {
    integrationId: GITHUB_CLI_INTEGRATION_ID,
    kind: 'github-cli',
    accountLabel: githubCli.login ?? '',
    state,
    capabilities: state === 'connected' ? ['token-source'] : [],
    githubCli,
  };
}

function projectGitHubCliConnection(
  observation: GitHubCliObservation,
): Connection {
  const none: CoreIntegrationGitHubCli = {
    login: null,
    tokenSourceKind: null,
    environmentVariable: null,
    hasCredentialStoreLogin: false,
    unavailableReason: null,
  };
  if (observation.kind === 'not-installed')
    return githubCliConnection('error', {
      ...none,
      unavailableReason: 'not_installed',
    });
  if (observation.kind === 'unparseable-output')
    return githubCliConnection('error', {
      ...none,
      unavailableReason: 'unparseable_output',
    });
  if (observation.kind === 'failed')
    return githubCliConnection('disconnected', none);
  const { entries } = observation;
  const hasCredentialStoreLogin = entries.some(
    (entry) => !ENVIRONMENT_VARIABLES.has(entry.tokenSource),
  );
  const active = entries.find((entry) => entry.active);
  if (!active)
    return githubCliConnection('disconnected', {
      ...none,
      hasCredentialStoreLogin,
    });
  return githubCliConnection('connected', {
    login: active.login === '' ? null : active.login,
    tokenSourceKind: tokenSourceKind(active.tokenSource),
    environmentVariable: environmentVariable(active.tokenSource),
    hasCredentialStoreLogin,
    unavailableReason: null,
  });
}

async function readLinear(
  linear: LinearIntegrationReadPort,
): Promise<Connection> {
  let credential: Awaited<
    ReturnType<LinearIntegrationPort['readCredentialState']>
  >;
  try {
    credential = await linear.readCredentialState();
  } catch (error) {
    throw hostReadFailed(error);
  }
  const connection = {
    integrationId: LINEAR_INTEGRATION_ID,
    kind: 'linear',
    accountLabel: '',
  };
  if (credential === 'unreadable')
    return { ...connection, state: 'error', capabilities: [] };
  const storedCredential = credential === 'stored';
  return {
    ...connection,
    state: storedCredential ? 'connected' : 'disconnected',
    capabilities: storedCredential ? ['issues', 'teams'] : [],
    linearCredential: { storedCredential },
  };
}

async function readGitHubCli(
  host: CoreIntegrationReadHost,
  signal: AbortSignal,
): Promise<Connection> {
  let observation: GitHubCliObservation;
  try {
    observation = await host.observeGitHubCli({ signal });
  } catch (error) {
    if (signal.aborted) throw canopyCancelledError();
    throw hostReadFailed(error);
  }
  return projectGitHubCliConnection(observation);
}

function assertServedScope(
  scope: CanopyWorkspaceScope | undefined,
  host: Pick<CoreIntegrationReadHost, 'authorityId' | 'targetId'>,
): void {
  if (
    (scope?.authorityId !== undefined &&
      scope.authorityId !== host.authorityId) ||
    (scope?.targetId !== undefined && scope.targetId !== host.targetId)
  )
    throw new CanopyOperationError({
      kind: 'capability_unavailable',
      message: 'The selected integration authority or target is unavailable.',
      retry: { kind: 'never' },
    });
}

function createRevisions(): (connection: Connection) => CoreIntegration {
  const last = new Map<string, { state: string; revision: number }>();
  return (connection) => {
    const state = JSON.stringify(connection);
    const previous = last.get(connection.integrationId);
    const revision =
      previous === undefined
        ? 0
        : previous.state === state
          ? previous.revision
          : previous.revision + 1;
    last.set(connection.integrationId, { state, revision });
    return { ...connection, revision };
  };
}

function scopeKey(scope: CanopyWorkspaceScope | undefined): string {
  const entries = Object.entries(scope ?? {}).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  return JSON.stringify(entries);
}

function createCursors(connectionCount: number): {
  mint(offset: number, scope: CanopyWorkspaceScope | undefined): string;
  read(cursor: string, scope: CanopyWorkspaceScope | undefined): number;
} {
  const key = randomBytes(32);
  const sign = (
    offset: number,
    scope: CanopyWorkspaceScope | undefined,
  ): string =>
    createHmac('sha256', key)
      .update(`${offset}\n${scopeKey(scope)}`)
      .digest('base64url');
  return {
    mint: (offset, scope) => `${offset}.${sign(offset, scope)}`,
    read: (cursor, scope) => {
      const match = /^(\d{1,4})\.([\w-]{43})$/.exec(cursor);
      const offset = match ? Number(match[1]) : Number.NaN;
      const expected = match ? Buffer.from(sign(offset, scope)) : null;
      const actual = match ? Buffer.from(match[2]) : null;
      if (
        !expected ||
        !actual ||
        expected.length !== actual.length ||
        !timingSafeEqual(expected, actual) ||
        offset < 1 ||
        offset >= connectionCount
      )
        throw new CanopyOperationError({
          kind: 'invalid_argument',
          code: 'core.integration.list.invalidCursor',
          message: 'The integration list cursor is not valid for this scope.',
          retry: { kind: 'never' },
        });
      return offset;
    },
  };
}

function resourceFailure(
  code:
    | 'core.integration.resource.kindUnsupported'
    | 'core.integration.resource.queryUnsupported',
  message: string,
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    code,
    message,
    retry: { kind: 'never' },
  });
}

function invalidResourceCursor(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'invalid_argument',
    code: 'core.integration.resource.invalidCursor',
    message:
      'The resource cursor is not valid for these params or this snapshot.',
    retry: { kind: 'never' },
  });
}

type Resource = CoreIntegrationResourceListResult['resources'][number];

function repositoryResources(snapshot: GitHubRepositorySnapshot): Resource[] {
  return snapshot.repositories.flatMap((repository): Resource[] =>
    repository.updatedAt === null
      ? []
      : [
          {
            integrationId: GITHUB_INTEGRATION_ID,
            resourceId: `github-repository.${Buffer.from(
              repository.fullName.toLowerCase(),
            ).toString('base64url')}`,
            kind: 'repository',
            name: repository.fullName,
            locator: repository.webUrl,
            capabilities: GITHUB_REPOSITORY_PERMISSIONS.filter((permission) =>
              repository.permissions.includes(permission),
            ),
            updatedAt: repository.updatedAt,
          },
        ],
  );
}

const MAX_RETRY_DELAY_MS = 86_400_000;

async function linearReadFailure(
  port: LinearIntegrationReadPort,
  result: Parameters<typeof linearFailure>[0],
): Promise<CanopyOperationError> {
  if (
    result.status === 'disconnected' &&
    (await port.readCredentialState()) === 'unreadable'
  )
    return new CanopyOperationError({
      kind: 'unavailable',
      message: 'The Linear credential store could not be read.',
      retry: { kind: 'same_request' },
    });
  return linearFailure(result);
}

function linearFailure(
  result: Exclude<
    LinearIssuePreviewResult | LinearTeamKeysResult,
    { status: 'ok' } | { status: 'unavailable' }
  >,
): CanopyOperationError {
  switch (result.status) {
    case 'disconnected':
      return new CanopyOperationError({
        kind: 'failed_precondition',
        code: 'core.integration.notAuthenticated',
        message: 'No working Linear API token is stored.',
        retry: { kind: 'never' },
      });
    case 'rate-limited':
      return new CanopyOperationError({
        kind: 'resource_exhausted',
        message: 'Linear is rate limiting requests.',
        retry:
          result.retryAfterMs === null
            ? { kind: 'same_request' }
            : {
                kind: 'same_request',
                delayMs: Math.min(
                  Math.max(0, Math.ceil(result.retryAfterMs)),
                  MAX_RETRY_DELAY_MS,
                ),
              },
      });
    case 'failed':
      return new CanopyOperationError({
        kind: 'unavailable',
        message: 'Linear could not be read.',
        retry: { kind: 'same_request' },
      });
  }
}

function linearIssueResource(
  scope: string,
  preview: Extract<LinearIssuePreviewResult, { status: 'ok' }>['preview'],
): CoreIntegrationResourceGetResult {
  return {
    integrationId: LINEAR_INTEGRATION_ID,
    resourceId: preview.identifier,
    kind: 'issue',
    name: preview.title,
    locator: preview.url,
    capabilities: [],
    updatedAt: preview.updatedAt,
    linearIssue: {
      description: preview.description,
      status: preview.status,
      statusType: preview.statusType ?? null,
      assignee: preview.assignee,
      assigneeAvatarUrl: preview.assigneeAvatarUrl ?? null,
      project: preview.project,
    },
    credentialScope: scope,
  };
}

function teamResources(
  result: Extract<LinearTeamKeysResult, { status: 'ok' }>,
): Resource[] {
  const updatedAt = new Date(result.fetchedAt).toISOString();
  return result.keys.map((key): Resource => ({
    integrationId: LINEAR_INTEGRATION_ID,
    resourceId: key,
    kind: 'team',
    name: key,
    locator: '',
    capabilities: [],
    updatedAt,
  }));
}

export function createCoreIntegrationHandlers(
  host: CoreIntegrationReadHost,
): CoreIntegrationHandlers {
  const { linear } = host;
  const connectionIds = linear
    ? [...CONNECTION_IDS, LINEAR_INTEGRATION_ID]
    : CONNECTION_IDS;
  const withRevision = createRevisions();
  const cursors = createCursors(connectionIds.length);
  const resourceCursors = createContinuations();
  const read = async (
    integrationId: string,
    signal: AbortSignal,
  ): Promise<CoreIntegration> => {
    if (signal.aborted) throw canopyCancelledError();
    return withRevision(
      integrationId === GITHUB_INTEGRATION_ID
        ? await readGitHub(host)
        : linear && integrationId === LINEAR_INTEGRATION_ID
          ? await readLinear(linear)
          : await readGitHubCli(host, signal),
    );
  };
  const listLinearTeams = async (
    port: LinearIntegrationReadPort,
    { kinds, query, cursor, limit }: CoreIntegrationResourceListParams,
    signal: AbortSignal,
  ): Promise<CoreIntegrationResourceListResult> => {
    if (kinds.length === 0 || kinds.some((kind) => kind !== 'team'))
      throw resourceFailure(
        'core.integration.resource.kindUnsupported',
        'The host lists Linear teams only.',
      );
    if (query !== null)
      throw resourceFailure(
        'core.integration.resource.queryUnsupported',
        'The host does not filter Linear teams.',
      );
    const result = await port.readTeamKeys({ signal });
    if (result.status !== 'ok') throw await linearReadFailure(port, result);
    if ((await port.readCurrentScope()) !== result.scope)
      throw new CanopyOperationError({
        kind: 'unavailable',
        message: 'The Linear credential changed during the read.',
        retry: { kind: 'same_request' },
      });
    const resources = teamResources(result);
    const binding = JSON.stringify([
      LINEAR_INTEGRATION_ID,
      result.scope,
      result.fetchedAt,
    ]);
    let start = 0;
    if (cursor !== null) {
      const position = resourceCursors.read(cursor, binding);
      start =
        position !== null && /^\d{1,6}$/.test(position) ? Number(position) : 0;
      if (start < 1 || start >= resources.length) throw invalidResourceCursor();
    }
    const end = start + limit;
    return {
      resources: resources.slice(start, end),
      nextCursor:
        end < resources.length
          ? resourceCursors.mint(String(end), binding)
          : null,
    };
  };
  return {
    'core.integration.get': async ({ scope, integrationId }, { signal }) => {
      assertServedScope(scope, host);
      if (!connectionIds.includes(integrationId))
        throw new CanopyOperationError({
          kind: 'not_found',
          code: 'core.integration.notFound',
          message: 'The host serves no integration with this id.',
          retry: { kind: 'never' },
        });
      return read(integrationId, signal);
    },
    'core.integration.list': async (
      { scope, pageSize, cursor },
      { signal },
    ): Promise<CoreIntegrationListResult> => {
      assertServedScope(scope, host);
      const start = cursor === undefined ? 0 : cursors.read(cursor, scope);
      const end = start + (pageSize ?? DEFAULT_PAGE_SIZE);
      const items: CoreIntegration[] = [];
      for (const integrationId of connectionIds.slice(start, end))
        items.push(await read(integrationId, signal));
      return {
        items,
        nextCursor:
          end < connectionIds.length ? cursors.mint(end, scope) : null,
      };
    },
    'core.integration.resource.list': async (
      { integrationId, kinds, query, cursor, limit },
      context,
    ): Promise<CoreIntegrationResourceListResult> => {
      if (linear && integrationId === LINEAR_INTEGRATION_ID)
        return listLinearTeams(
          linear,
          { integrationId, kinds, query, cursor, limit },
          context.signal,
        );
      if (integrationId !== GITHUB_INTEGRATION_ID)
        throw new CanopyOperationError({
          kind: 'not_found',
          code: 'core.integration.notFound',
          message: 'The host serves no resources for this integration.',
          retry: { kind: 'never' },
        });
      if (kinds.length === 0 || kinds.some((kind) => kind !== 'repository'))
        throw resourceFailure(
          'core.integration.resource.kindUnsupported',
          'The host lists repositories only.',
        );
      if (query !== null)
        throw resourceFailure(
          'core.integration.resource.queryUnsupported',
          'The host does not filter repositories.',
        );
      let snapshot: GitHubRepositorySnapshot;
      try {
        snapshot = await host.github.listRepositories({
          signal: context.signal,
        });
      } catch (error) {
        throw gitHubFailure(error, {
          notAuthenticated: 'core.integration.notAuthenticated',
        });
      }
      const resources = repositoryResources(snapshot);
      const binding = JSON.stringify([integrationId, snapshot.snapshotId]);
      let start = 0;
      if (cursor !== null) {
        const position = resourceCursors.read(cursor, binding);
        start =
          position !== null && /^\d{1,6}$/.test(position)
            ? Number(position)
            : 0;
        if (start < 1 || start >= resources.length)
          throw invalidResourceCursor();
      }
      const end = start + limit;
      return {
        resources: resources.slice(start, end),
        nextCursor:
          end < resources.length
            ? resourceCursors.mint(String(end), binding)
            : null,
      };
    },
    'core.integration.resource.get': async (
      { integrationId, resourceId, workspaceSlug },
      context,
    ): Promise<CoreIntegrationResourceGetResult> => {
      if (!linear || integrationId !== LINEAR_INTEGRATION_ID)
        throw new CanopyOperationError({
          kind: 'not_found',
          code: 'core.integration.notFound',
          message: 'The host serves no resource reads for this integration.',
          retry: { kind: 'never' },
        });
      const result = await linear.readIssue(
        {
          identifier: resourceId,
          ...(workspaceSlug === undefined ? {} : { workspaceSlug }),
        },
        { signal: context.signal },
      );
      if (result.status === 'ok')
        return linearIssueResource(result.scope, result.preview);
      if (result.status === 'unavailable')
        throw new CanopyOperationError({
          kind: 'not_found',
          code: 'core.integration.resource.notFound',
          message: 'The Linear credential reaches no such issue.',
          retry: { kind: 'never' },
        });
      throw await linearReadFailure(linear, result);
    },
  };
}

function starFailure(
  outcome: Exclude<GitHubCliStarOutcome, { kind: 'starred' }>,
): CanopyOperationError {
  switch (outcome.kind) {
    case 'not-installed':
      return new CanopyOperationError({
        kind: 'failed_precondition',
        code: 'core.integration.githubCli.notInstalled',
        message: 'The GitHub CLI is not installed.',
        retry: { kind: 'never' },
      });
    case 'not-authenticated':
      return new CanopyOperationError({
        kind: 'failed_precondition',
        code: 'core.integration.notAuthenticated',
        message: 'The GitHub CLI is not signed in to github.com.',
        retry: { kind: 'never' },
      });
    case 'failed':
      return new CanopyOperationError(
        {
          kind: 'unavailable',
          code: 'core.integration.sourceRepository.star.failed',
          message: 'The GitHub CLI could not star the repository.',
          retry: { kind: 'same_request' },
        },
        new Error(outcome.detail),
      );
  }
}

export type SourceRepositoryStarHost = Pick<
  CoreIntegrationHost,
  'sourceRepository' | 'starRepository'
>;

export function createSourceRepositoryStarHandler(
  host: SourceRepositoryStarHost,
): CoreIntegrationInstructionHandlers['core.integration.sourceRepository.star'] {
  return async (_params, context) => {
    const repository = host.sourceRepository;
    if (repository === null)
      throw new CanopyOperationError({
        kind: 'capability_unavailable',
        code: 'core.integration.sourceRepository.unavailable',
        message: 'This build declares no source repository to star.',
        retry: { kind: 'never' },
      });
    const outcome = await host.starRepository(repository, {
      signal: context.signal,
    });
    if (outcome.kind !== 'starred') throw starFailure(outcome);
    return {
      repository: { owner: repository.owner, repo: repository.repo },
    };
  };
}

export interface GitHubCliStatusReadHost {
  runGitHubCliStatus(options: {
    readonly signal: AbortSignal;
    readonly environmentTokens: CoreIntegrationGitHubCliStatusReadParams['environmentTokens'];
    readonly configDirectory: CoreIntegrationGitHubCliStatusReadParams['configDirectory'];
  }): Promise<GitHubCliStatusRun>;
}

export function projectGitHubCliStatus(
  observation: GitHubCliObservation,
): CoreIntegrationGitHubCliStatusReadResult {
  const { state, githubCli } = projectGitHubCliConnection(observation);
  if (state === 'connecting' || githubCli === undefined)
    throw new Error('GitHub CLI projection is incomplete.');
  return { state, githubCli };
}

export function createGitHubCliStatusReadHandler(
  host: GitHubCliStatusReadHost,
): CanopyQueryHandler<
  'core.integration.githubCli.status.read',
  CanopyHandlerContext
> {
  return async (params, context) => {
    let run: GitHubCliStatusRun;
    try {
      run = await host.runGitHubCliStatus({
        signal: context.signal,
        environmentTokens: params.environmentTokens,
        configDirectory: params.configDirectory,
      });
    } catch (error) {
      if (context.signal.aborted) throw canopyCancelledError();
      throw new CanopyOperationError(
        {
          kind: 'internal',
          code: 'core.integration.githubCli.status.readFailed',
          message: 'The host could not run the GitHub CLI status check.',
          retry: { kind: 'never' },
        },
        error,
      );
    }
    return projectGitHubCliStatus(
      run.kind === 'output' ? parseGitHubCliStatusOutput(run.stdout) : run,
    );
  };
}

export interface CredentialValidateHost {
  readonly linear?: Pick<LinearIntegrationPort, 'validate'>;
  readonly cloudAccount?: CloudAccountCredentialPort;
  readonly modelGateway?: ModelGatewayCredentialPort;
}

export function createCredentialValidateHandler(
  host: CredentialValidateHost,
): CoreIntegrationInstructionHandlers['core.integration.credential.validate'] {
  return async (params, context) => {
    const options = { signal: context.signal };
    switch (params.credentialKind) {
      case 'linear.apiToken':
        if (!host.linear) throw credentialKindUnavailable('Linear');
        return host.linear.validate(params.secret, options);
      case 'canopyCloud.apiKey':
        if (!host.cloudAccount) throw credentialKindUnavailable('Cloud');
        return credentialVerdict(
          await host.cloudAccount.validate(params.secret, options),
        );
      case 'modelGateway.apiKey':
        if (!host.modelGateway) throw credentialKindUnavailable('AI gateway');
        return credentialVerdict(
          await host.modelGateway.validate(
            {
              organizationId: params.organizationId,
              baseUrl: params.baseUrl,
              secret: params.secret,
              ...(params.gatewayId ? { gatewayId: params.gatewayId } : {}),
            },
            options,
          ),
        );
    }
  };
}

export function createCoreIntegrationInstructionHandlers(
  host: SourceRepositoryStarHost & CredentialValidateHost,
): CoreIntegrationInstructionHandlers {
  return {
    'core.integration.sourceRepository.star':
      createSourceRepositoryStarHandler(host),
    'core.integration.credential.validate':
      createCredentialValidateHandler(host),
  };
}

function credentialKindUnavailable(label: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message: `This host validates no ${label} credential.`,
    retry: { kind: 'never' },
  });
}

function credentialVerdict(
  outcome: CredentialProbeOutcome,
): CoreIntegrationCredentialValidateResult {
  switch (outcome.kind) {
    case 'verdict':
      return outcome.verdict;
    case 'storage-unavailable':
      throw new CanopyOperationError(
        {
          kind: 'unavailable',
          code: 'core.integration.credential.storageUnavailable',
          message: 'Secure storage is unavailable for this credential.',
          retry: { kind: 'never' },
        },
        outcome.cause,
      );
    case 'outside-account-policy':
      throw new CanopyOperationError(
        {
          kind: 'permission_denied',
          code: 'core.integration.credential.outsideAccountPolicy',
          message: "The account's policy does not cover this credential.",
          retry: { kind: 'never' },
        },
        outcome.cause,
      );
    case 'not-configured':
      throw new CanopyOperationError(
        {
          kind: 'capability_unavailable',
          message: 'This host has no provider configured for this credential.',
          retry: { kind: 'never' },
        },
        outcome.cause,
      );
  }
}
