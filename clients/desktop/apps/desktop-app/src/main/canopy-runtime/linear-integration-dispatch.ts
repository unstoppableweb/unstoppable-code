import type { LinearStatus } from '@canopy/desktop-shared/types';
import {
  CORE_INTEGRATION_GRANTS,
  LINEAR_INTEGRATION_ID,
  type CanopyCallerDescriptor,
  type CoreIntegrationLinearCredentialCheckResult,
  type CoreIntegrationResourceGetResult,
  type CoreIntegrationResourceListResult,
} from '@canopy/protocol/canopy-core';
import type {
  LinearIssuePreviewRequest,
  LinearIssuePreviewResult,
  LinearTeamKeysResult,
} from '@canopy/protocol/reference-previews';
import {
  captureLinearForLegacyIpc,
  INVALID_LINEAR_TOKEN,
  type CoreIntegrationDispatcher,
} from './core-integration-adapter';
import { readLinearPreviewScopeOnDaemon } from './daemon-integration-connections-route';
import { checkStoredLinearTokenInDaemon } from './daemon-linear-issue-search-route';
import { remoteBridgeOfCaller } from './desktop-ipc-caller';
import { preserveRuntimeCauseError } from './runtime-cause-error';

/*
 * The `core.integration.*` projections behind the Linear validate and
 * reference-preview channels. Each call holds only its own grant. Validation
 * returns the legacy status the host captured, byte for byte; the previews
 * map core-daemon's typed answers back to the reader's legacy results.
 */

const LINEAR_SECRET_MAX_LENGTH = 16384;
// The saved key's check could not reach Linear; the row offers Check again.
const LINEAR_UNREACHABLE = 'Couldn’t reach Linear.';

/** `settings:validate-linear-token`: probes the candidate, storing nothing. */
export async function validateLinearTokenForIpc(
  dispatcher: CoreIntegrationDispatcher,
  caller: CanopyCallerDescriptor,
  token: string,
): Promise<LinearStatus> {
  // Trimmed once, as the legacy handler sent it to Linear.
  const secret = token.trim();
  if (!secret) return { authenticated: false, displayName: null, error: null };
  // Linear refused a candidate this long before; the secret bound would throw.
  if (secret.length > LINEAR_SECRET_MAX_LENGTH)
    return {
      authenticated: false,
      displayName: null,
      error: INVALID_LINEAR_TOKEN,
    };
  return preserveRuntimeCauseError(
    captureLinearForLegacyIpc('validation', () =>
      dispatcher.instruction(
        'core.integration.credential.validate',
        { credentialKind: 'linear.apiToken', secret },
        { caller: { ...caller, grants: [CORE_INTEGRATION_GRANTS.write] } },
      ),
    ),
  );
}

const LINEAR_NOT_SIGNED_IN: LinearStatus = {
  authenticated: false,
  displayName: null,
  error: null,
};

/**
 * `settings:validate-linear-token` with no token (CAN-10582): the saved key's
 * verdict from core-daemon. A paired Remote Control device may not use the
 * saved key, so it reads as not signed in, as before.
 */
export async function validateStoredLinearTokenForIpc(
  caller: CanopyCallerDescriptor,
  check: () => Promise<CoreIntegrationLinearCredentialCheckResult> = checkStoredLinearTokenInDaemon,
): Promise<LinearStatus> {
  if (remoteBridgeOfCaller(caller) !== null) return LINEAR_NOT_SIGNED_IN;
  const verdict = await check().catch(
    (): CoreIntegrationLinearCredentialCheckResult => ({
      valid: false,
      errorKind: 'unreachable',
    }),
  );
  if (verdict.valid)
    return {
      authenticated: true,
      displayName: verdict.displayName ?? '',
      error: null,
    };
  if (verdict.errorKind === 'absent') return LINEAR_NOT_SIGNED_IN;
  return {
    authenticated: false,
    displayName: null,
    error:
      verdict.errorKind === 'unreachable'
        ? LINEAR_UNREACHABLE
        : INVALID_LINEAR_TOKEN,
  };
}

/** The error payload of a failed dispatch, when it carries one. */
function failurePayload(error: unknown): {
  readonly kind?: unknown;
  readonly code?: unknown;
  readonly retry?: unknown;
} | null {
  if (typeof error !== 'object' || error === null) return null;
  const payload: unknown = Reflect.get(error, 'payload');
  return typeof payload === 'object' && payload !== null ? payload : null;
}

/** A rate limit's retry delay, when the failure names one. */
function retryDelayMs(payload: { readonly retry?: unknown }): number | null {
  const { retry } = payload;
  if (typeof retry !== 'object' || retry === null) return null;
  const delayMs: unknown = Reflect.get(retry, 'delayMs');
  return typeof delayMs === 'number' ? delayMs : null;
}

type LinearReadFailure =
  | { readonly status: 'disconnected' }
  | { readonly status: 'not-found' }
  | { readonly status: 'rate-limited'; readonly retryAfterMs: number | null }
  | { readonly status: 'failed' };

/**
 * A failed daemon Linear read as the reader's status, from its typed error
 * (core-runtime core-integration.ts linearFailure). When Linear rejects the
 * credential, core-daemon's shared preview reader has already held its scope
 * back for one freshness window.
 */
function linearReadFailure(error: unknown): LinearReadFailure {
  const payload = failurePayload(error);
  if (payload?.code === 'core.integration.notAuthenticated') {
    return { status: 'disconnected' };
  }
  if (payload?.code === 'core.integration.resource.notFound')
    return { status: 'not-found' };
  if (payload?.kind === 'resource_exhausted')
    return { status: 'rate-limited', retryAfterMs: retryDelayMs(payload) };
  return { status: 'failed' };
}

/** The scope core-daemon reports, which the renderer keys previews by. */
async function currentLinearScope(): Promise<string | null> {
  return (await readLinearPreviewScopeOnDaemon()).scope;
}

/**
 * `reference-preview:linear-issue`: one issue through `resource.get`, which
 * core-daemon reads (CAN-9907 L0), as the reader's legacy result. Results
 * carry core-daemon's scope, the one `reference-preview:linear-scope` reports.
 */
export async function readLinearIssueForIpc(
  dispatcher: CoreIntegrationDispatcher,
  caller: CanopyCallerDescriptor,
  request: LinearIssuePreviewRequest,
): Promise<LinearIssuePreviewResult> {
  let resource: CoreIntegrationResourceGetResult;
  try {
    resource = await dispatcher.query(
      'core.integration.resource.get',
      {
        integrationId: LINEAR_INTEGRATION_ID,
        resourceId: request.identifier,
        ...(request.workspaceSlug === undefined
          ? {}
          : { workspaceSlug: request.workspaceSlug }),
      },
      { caller: { ...caller, grants: [CORE_INTEGRATION_GRANTS.read] } },
    );
  } catch (error) {
    const failure = linearReadFailure(error);
    if (failure.status !== 'not-found') return failure;
    const scope = await currentLinearScope();
    return scope === null
      ? { status: 'disconnected' }
      : { status: 'unavailable', scope };
  }
  const scope = resource.credentialScope ?? (await currentLinearScope());
  const issue = resource.linearIssue;
  if (scope === null) return { status: 'disconnected' };
  if (!issue) return { status: 'failed' };
  return {
    status: 'ok',
    scope,
    preview: {
      identifier: resource.resourceId,
      title: resource.name,
      url: resource.locator,
      description: issue.description,
      status: issue.status,
      statusType: issue.statusType,
      assignee: issue.assignee,
      assigneeAvatarUrl: issue.assigneeAvatarUrl,
      project: issue.project,
      updatedAt: resource.updatedAt,
    },
  };
}

/** Linear's team catalog is at most 5,000 keys: 25 pages of 200. */
const TEAM_PAGE_LIMIT = 200;
const MAX_TEAM_PAGES = 25;

/**
 * `reference-preview:linear-teams`: the team keys through `resource.list`,
 * which core-daemon reads (CAN-9907 L0), every page, as the reader's legacy
 * result with core-daemon's scope.
 */
export async function readLinearTeamKeysForIpc(
  dispatcher: CoreIntegrationDispatcher,
  caller: CanopyCallerDescriptor,
): Promise<LinearTeamKeysResult> {
  const keys: string[] = [];
  let fetchedAt: number | null = null;
  let cursor: string | null = null;
  try {
    for (let page = 0; page < MAX_TEAM_PAGES; page += 1) {
      const result: CoreIntegrationResourceListResult = await dispatcher.query(
        'core.integration.resource.list',
        {
          integrationId: LINEAR_INTEGRATION_ID,
          kinds: ['team'],
          query: null,
          cursor,
          limit: TEAM_PAGE_LIMIT,
        },
        { caller: { ...caller, grants: [CORE_INTEGRATION_GRANTS.read] } },
      );
      for (const resource of result.resources) {
        keys.push(resource.name);
        // Every team carries the time the daemon read the catalog.
        fetchedAt ??= Date.parse(resource.updatedAt);
      }
      cursor = result.nextCursor;
      if (cursor === null) break;
    }
  } catch (error) {
    const failure = linearReadFailure(error);
    if (failure.status === 'disconnected') return { status: 'disconnected' };
    const scope = await currentLinearScope();
    if (scope === null) return { status: 'disconnected' };
    return failure.status === 'rate-limited'
      ? { status: 'rate-limited', scope, retryAfterMs: failure.retryAfterMs }
      : { status: 'failed', scope };
  }
  const scope = await currentLinearScope();
  if (scope === null) return { status: 'disconnected' };
  if (cursor !== null) return { status: 'failed', scope };
  return {
    status: 'ok',
    scope,
    keys,
    fetchedAt:
      fetchedAt !== null && Number.isFinite(fetchedAt) ? fetchedAt : Date.now(),
  };
}
