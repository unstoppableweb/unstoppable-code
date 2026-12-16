// ---------------------------------------------------------------------------
// Linking a member's Linear account to an account and one computer
// (CAN-10227, Bot triggers). Discord's link flow is the template.
//
// Start (`account.linear.link.start`, a signed-in settings write, from
// desktop or web): the computer must be the account's and paired for agents;
// a single-use state (32 random bytes, stored hashed, 10 minutes) pins the
// account, the computer, the app's client id and the exact `redirect_uri`
// sent; the answer is Linear's authorize URL as the user (`actor=user`), with
// the `read` scope and a PKCE S256 challenge. The verifier is an HMAC of the
// state under the app's client secret, so nothing more is stored and the
// state alone (it travels in URLs) can't rebuild it.
//
// Callback (Linear's redirect, in a browser):
//  1. signed out → the route sends the browser to sign in and back, and
//     nothing is read or spent;
//  2. consume the state once (unknown, spent or expired → `expired`);
//  3. the signed-in account must be the one that started it
//     (`wrong_account`), so a link someone else started can never attach
//     the person's Linear user to that someone's computer;
//  4. Linear's `access_denied` → `cancelled`; no code → `failed`;
//  5. exchange the code with the pinned `redirect_uri` and the verifier,
//     read `viewer { id app admin organization { id name } }`, and revoke the token at
//     once: we keep no member token, only the two ids and the name;
//  6. the computer is still paired, Bot triggers are on, and the brand has
//     an OAuth identity for the connection;
//  7. one transaction (`commitChannelLinkInTx`) refuses a Linear user
//     another account holds (`linked_elsewhere`), supersedes this account's
//     own link for that workspace, and creates the "Linear" connection and
//     the link.
// Logs carry reason codes only: never a code, token, state, name or id.
// ---------------------------------------------------------------------------

import 'server-only';
import { createHash, createHmac } from 'node:crypto';
import type {
  AccountLinearLinkStartResult,
  LinearLinkOutcome,
} from '@canopy/protocol/settings/account-linear-link';
import { loggerFor } from '@/lib/logger';
import type {
  ChannelLinkAttempt,
  NewChannelLinkAttempt,
} from '@/lib/messaging-channels/core/ports';
import type {
  ChannelLinkCommit,
  ChannelLinkCommitResult,
  ChannelLinkComputer,
} from '@/lib/messaging-channels/channel-links';
import type { PolicyToolCatalog } from '@/lib/oauth-server/contract';
import type { OAuthServerIdentity } from '@/lib/oauth-server/issuer';
import { buildSlackConnectionPolicy } from '@/lib/slack/link/connection-policy';
import {
  hashLinkSecret,
  isLinkSecretShape,
  mintLinkSecret,
} from '@/lib/slack/link/tokens';
import { isLinearId, type LinearAppConfig } from '../config';

const log = loggerFor('linear-app/link');

/** How long a started link waits for Linear's redirect. */
export const LINEAR_LINK_ATTEMPT_TTL_MS = 10 * 60_000;
/** At most this many unfinished links per account. */
export const LINEAR_LINK_PENDING_CAP = 5;

const LINEAR_AUTHORIZE_URL = 'https://linear.app/oauth/authorize';
const LINEAR_TOKEN_URL = 'https://api.linear.app/oauth/token';
const LINEAR_REVOKE_URL = 'https://api.linear.app/oauth/revoke';
const LINEAR_GRAPHQL_URL = 'https://api.linear.app/graphql';
const LINEAR_LINK_SCOPE = 'read';
const PKCE_LABEL = 'canopy-linear-link-pkce-v1';
const CALL_TIMEOUT_MS = 5_000;
const REALM_NAME_MAX = 120;

export type LinearFetch = (
  input: string,
  init: RequestInit,
) => Promise<Response>;

/** Where linking keeps its state; the golden runs over an in-memory one. */
export interface LinearLinkStore {
  countPendingAttempts(userId: number, now: Date): Promise<number>;
  createAttempt(attempt: NewChannelLinkAttempt, now: Date): Promise<void>;
  /** Consumes the attempt once; null when unknown, spent or expired. */
  consumeAttempt(
    stateHash: string,
    now: Date,
  ): Promise<ChannelLinkAttempt | null>;
  findComputer(
    userId: number,
    lookup:
      | { readonly remoteId: string }
      | { readonly agentRemoteIdentityId: number },
  ): Promise<ChannelLinkComputer | null>;
  /** Makes sure `canopy:linear` exists, then commits in one transaction. */
  commitLink(commit: ChannelLinkCommit): Promise<ChannelLinkCommitResult>;
}

export interface LinearLinkStartDeps {
  readonly store: LinearLinkStore;
  readonly config: () => LinearAppConfig | null;
  /** The deployment's one registered link callback URL. */
  readonly redirectUri: () => string | null;
  readonly now?: () => Date;
}

/** The PKCE verifier for one state: never stored, rebuilt at the callback. */
function pkceVerifier(config: LinearAppConfig, state: string): string {
  return createHmac('sha256', config.clientSecret)
    .update(`${PKCE_LABEL}\0${state}`, 'utf8')
    .digest('base64url');
}

/** `account.linear.link.start`, for an account Linear linking is offered to. */
export async function startLinearLink(
  input: { readonly userId: number; readonly remoteId: string },
  deps: LinearLinkStartDeps,
): Promise<AccountLinearLinkStartResult | null> {
  const config = deps.config();
  const redirectUri = deps.redirectUri();
  if (config === null || redirectUri === null) return null;
  const now = deps.now?.() ?? new Date();
  const computer = await deps.store.findComputer(input.userId, {
    remoteId: input.remoteId,
  });
  if (computer === null || !computer.paired)
    return { ok: false, reason: 'computer_not_paired' };
  if (
    (await deps.store.countPendingAttempts(input.userId, now)) >=
    LINEAR_LINK_PENDING_CAP
  )
    return { ok: false, reason: 'too_many_attempts' };
  const state = mintLinkSecret();
  await deps.store.createAttempt(
    {
      channel: 'linear',
      flow: 'oauth',
      stateHash: hashLinkSecret(state),
      nonceHash: null,
      userId: input.userId,
      sessionId: null,
      realm: config.clientId,
      agentRemoteIdentityId: computer.agentRemoteIdentityId,
      expiresAt: new Date(now.getTime() + LINEAR_LINK_ATTEMPT_TTL_MS),
      redirectUri,
    },
    now,
  );
  const challenge = createHash('sha256')
    .update(pkceVerifier(config, state), 'utf8')
    .digest('base64url');
  const url = new URL(LINEAR_AUTHORIZE_URL);
  url.search = new URLSearchParams({
    client_id: config.clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: LINEAR_LINK_SCOPE,
    actor: 'user',
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
  }).toString();
  return { ok: true, authorizeUrl: url.toString() };
}

/** The signed-in account the callback arrived with. */
export interface LinearLinkSession {
  readonly userId: number;
  readonly userExternalId: string;
}

export interface LinearLinkCallbackDeps extends LinearLinkStartDeps {
  readonly fetch: LinearFetch;
  /** Bot triggers for the session's own account. */
  readonly gateEnabled: () => Promise<boolean>;
  readonly identity: () => OAuthServerIdentity | null;
  readonly catalog: PolicyToolCatalog;
  /**
   * Told once a link commits (CAN-10221): the workspace and whether Linear
   * reported the person as its admin, so the callback can continue to the
   * app install (a hint only; Linear's consent screen decides).
   */
  readonly onLinked?: (linked: {
    readonly organizationId: string;
    readonly viewerAdmin: boolean;
  }) => void;
}

function refuse(outcome: LinearLinkOutcome, reason: string): LinearLinkOutcome {
  log.warn('linear.link.refused', { outcome, reason });
  return outcome;
}

/** Only `read`: a token granting more is refused (and still revoked). */
function scopeIsRead(scope: unknown): boolean {
  if (scope === undefined) return true;
  const scopes = Array.isArray(scope)
    ? scope
    : typeof scope === 'string'
      ? scope.split(/[\s,]+/).filter((part) => part !== '')
      : null;
  return (
    scopes !== null &&
    scopes.length > 0 &&
    scopes.every((part) => part === LINEAR_LINK_SCOPE)
  );
}

type Exchange =
  | { readonly ok: true; readonly token: string; readonly scopeOk: boolean }
  | { readonly ok: false };

async function exchangeCode(
  deps: LinearLinkCallbackDeps,
  config: LinearAppConfig,
  input: { code: string; redirectUri: string; verifier: string },
): Promise<Exchange> {
  try {
    const response = await deps.fetch(LINEAR_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: input.code,
        redirect_uri: input.redirectUri,
        client_id: config.clientId,
        client_secret: config.clientSecret,
        code_verifier: input.verifier,
      }).toString(),
      signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
    });
    if (!response.ok) return { ok: false };
    const body: unknown = await response.json();
    if (typeof body !== 'object' || body === null) return { ok: false };
    const token: unknown = Reflect.get(body, 'access_token');
    if (typeof token !== 'string' || token === '') return { ok: false };
    return {
      ok: true,
      token,
      scopeOk: scopeIsRead(Reflect.get(body, 'scope')),
    };
  } catch {
    return { ok: false };
  }
}

async function revokeToken(
  deps: LinearLinkCallbackDeps,
  token: string,
): Promise<boolean> {
  try {
    const response = await deps.fetch(LINEAR_REVOKE_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Authorization: `Bearer ${token}`,
      },
      body: new URLSearchParams({
        token,
        token_type_hint: 'access_token',
      }).toString(),
      signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
    });
    return response.ok;
  } catch {
    return false;
  }
}

interface LinearViewer {
  readonly userId: string;
  readonly organizationId: string;
  readonly organizationName: string;
  readonly admin: boolean;
}

const VIEWER_QUERY =
  'query { viewer { id app admin organization { id name } } }';

/** Who signed in, read with their own token. */
async function readViewer(
  deps: LinearLinkCallbackDeps,
  token: string,
): Promise<LinearViewer | null> {
  try {
    const response = await deps.fetch(LINEAR_GRAPHQL_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ query: VIEWER_QUERY }),
      signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
    });
    if (!response.ok) return null;
    const body: unknown = await response.json();
    const data: unknown =
      typeof body === 'object' && body !== null
        ? Reflect.get(body, 'data')
        : null;
    const viewer: unknown =
      typeof data === 'object' && data !== null
        ? Reflect.get(data, 'viewer')
        : null;
    if (typeof viewer !== 'object' || viewer === null) return null;
    if (Reflect.get(viewer, 'app') !== false) return null;
    const organization: unknown = Reflect.get(viewer, 'organization');
    if (typeof organization !== 'object' || organization === null) return null;
    const userId: unknown = Reflect.get(viewer, 'id');
    const organizationId: unknown = Reflect.get(organization, 'id');
    const name: unknown = Reflect.get(organization, 'name');
    if (!isLinearId(userId) || !isLinearId(organizationId)) return null;
    return {
      userId,
      organizationId,
      organizationName:
        typeof name === 'string' ? name.trim().slice(0, REALM_NAME_MAX) : '',
      admin: Reflect.get(viewer, 'admin') === true,
    };
  } catch {
    return null;
  }
}

/** Linear's redirect: links the Linear user, or why not. */
export async function completeLinearLink(
  input: {
    readonly params: URLSearchParams;
    readonly session: LinearLinkSession;
  },
  deps: LinearLinkCallbackDeps,
): Promise<LinearLinkOutcome> {
  const now = deps.now?.() ?? new Date();
  const config = deps.config();
  const configuredRedirectUri = deps.redirectUri();
  if (config === null || configuredRedirectUri === null)
    return refuse('unavailable', 'not_configured');
  const state = input.params.get('state');
  if (!isLinkSecretShape(state)) return refuse('failed', 'state_invalid');
  const attempt = await deps.store.consumeAttempt(hashLinkSecret(state), now);
  if (attempt === null) return refuse('expired', 'attempt_unknown');
  if (attempt.userId !== input.session.userId)
    return refuse('wrong_account', 'session_mismatch');
  if (
    attempt.flow !== 'oauth' ||
    attempt.realm !== config.clientId ||
    attempt.agentRemoteIdentityId === null
  )
    return refuse('failed', 'attempt_mismatch');
  const linearError = input.params.get('error');
  if (linearError !== null)
    return linearError === 'access_denied'
      ? refuse('cancelled', 'access_denied')
      : refuse('failed', 'linear_error');
  const code = input.params.get('code');
  if (code === null || code === '' || code.length > 512)
    return refuse('failed', 'code_missing');

  // Linear requires the exchange to repeat the authorize request's exact
  // `redirect_uri`, so a configuration change mid-flow can't break it.
  const exchange = await exchangeCode(deps, config, {
    code,
    redirectUri: attempt.redirectUri ?? configuredRedirectUri,
    verifier: pkceVerifier(config, state),
  });
  if (!exchange.ok) return refuse('failed', 'exchange_failed');
  const viewer = exchange.scopeOk
    ? await readViewer(deps, exchange.token)
    : null;
  if (!(await revokeToken(deps, exchange.token)))
    return refuse('failed', 'revoke_failed');
  if (!exchange.scopeOk) return refuse('failed', 'scope_mismatch');
  if (viewer === null) return refuse('failed', 'identity_unreadable');

  const computer = await deps.store.findComputer(attempt.userId, {
    agentRemoteIdentityId: attempt.agentRemoteIdentityId,
  });
  if (computer === null || !computer.paired)
    return refuse('failed', 'computer_unpaired');
  if (!(await deps.gateEnabled())) return refuse('unavailable', 'gate_off');
  const identity = deps.identity();
  if (identity === null) return refuse('unavailable', 'identity_missing');
  // The same no-access placeholder policy as the messaging links: the
  // connection holds no token, and `linear` makes no hosted call.
  const policy = buildSlackConnectionPolicy(computer.remoteId, deps.catalog);
  if (policy === null) return refuse('failed', 'policy_over_bound');
  try {
    const committed = await deps.store.commitLink({
      channel: 'linear',
      realm: viewer.organizationId,
      realmName:
        viewer.organizationName === '' ? null : viewer.organizationName,
      externalUserId: viewer.userId,
      userId: attempt.userId,
      userExternalId: input.session.userExternalId,
      computer: {
        agentRemoteIdentityId: computer.agentRemoteIdentityId,
        remoteId: computer.remoteId,
      },
      connection: {
        brand: identity.brand,
        resourceUrl: identity.resources.tasks,
        issuerUrl: identity.issuer.issuerUrl,
        redirectUri: configuredRedirectUri,
        policy,
        catalog: deps.catalog,
      },
      now,
    });
    if (!committed.ok)
      return committed.reason === 'client_disabled'
        ? refuse('unavailable', 'client_disabled')
        : refuse('linked_elsewhere', 'linked_elsewhere');
    log.info('linear.link.linked', {
      superseded: String(committed.superseded),
    });
    deps.onLinked?.({
      organizationId: viewer.organizationId,
      viewerAdmin: viewer.admin,
    });
    return 'linked';
  } catch (error) {
    log.error('linear.link.commit_failed', {
      error: error instanceof Error ? error.name : 'unknown',
    });
    return 'failed';
  }
}
