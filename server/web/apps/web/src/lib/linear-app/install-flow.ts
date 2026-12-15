// ---------------------------------------------------------------------------
// A Linear admin installs the "Unstoppable" app for their workspace
// (CAN-10228, S5 D0 §2).
//
// Start: the member link callback (CAN-10227) continues here when Linear
// reported the member as an admin and the workspace has no enabled install
// (`continueToLinearInstall`). A single-use state (32 random bytes, stored
// hashed, 10 minutes) in `channel_link_attempts` (`channel='linear'`,
// `flow='install'`) pins the account, the workspace the link named and the
// exact `redirect_uri`; the answer is Linear's authorize URL with
// `actor=app`, the app's scopes and PKCE (S256). Non-admins get
// `ask_admin`: "Ask a Linear admin to install the Unstoppable app". The admin
// flag is only a hint for which step to offer; Linear's consent screen is
// the real check.
//
// Callback (Linear's redirect, in a browser, signed in):
//  1. consume the state once (unknown, spent or expired → `expired`);
//  2. the signed-in account must be the one that started it;
//  3. Linear's `access_denied` → `cancelled`; no code → `failed`;
//  4. exchange the code with the pinned `redirect_uri` and PKCE verifier;
//  5. read who the app token is; the flag is on, Linear granted `read` and
//     `write`, and the token's own `viewer.organization` is the workspace
//     the state pinned:
//     an admin of several workspaces may pick another on Linear's screen,
//     which is refused `org_mismatch`;
//  6. save the install under that organization, tokens encrypted.
// After the exchange, a refusal revokes the token, so nothing we refuse stays
// installed, unless that workspace already has an enabled install, which a
// revoke could end. Logs carry reason codes only, never a code, token, state
// or Linear id; only the signed-out bounce carries Linear's code and state,
// unspent, through sign-in and back.
// ---------------------------------------------------------------------------

import 'server-only';
import { loggerFor } from '@/lib/logger';
import {
  hashLinkSecret,
  isLinkSecretShape,
  mintLinkSecret,
} from '@/lib/slack/link/tokens';
import type { LinearAppConfig } from './config';
import {
  hasEnabledLinearInstall,
  saveLinearAppInstall,
  type LinearAppInstallStore,
} from './installs';
import {
  exchangeLinearCode,
  linearAuthorizeUrl,
  linearPkce,
  readLinearViewer,
  revokeLinearToken,
  type LinearFetch,
  type LinearTokenGrant,
} from './oauth';

const log = loggerFor('linear-app/install');

/** How long a started install waits for Linear's redirect. */
export const LINEAR_INSTALL_ATTEMPT_TTL_MS = 10 * 60_000;
/** At most this many unfinished Linear flows per account. */
export const LINEAR_PENDING_ATTEMPT_CAP = 5;

/**
 * The app's scopes: `write` for S6's labels and replies, the `app:` scopes so
 * people can delegate issues to the app and mention it. One consent, no
 * re-install later.
 */
export const LINEAR_INSTALL_SCOPES = [
  'read',
  'write',
  'app:assignable',
  'app:mentionable',
] as const;

/** What an install cannot work without. */
const LINEAR_REQUIRED_SCOPES = ['read', 'write'] as const;

export interface LinearInstallAttempt {
  readonly userId: number;
  readonly organizationId: string;
  readonly redirectUri: string;
}

/** `channel_link_attempts` rows with `flow='install'`; Postgres outside tests. */
export interface LinearInstallAttemptStore {
  countPending(userId: number, now: Date): Promise<number>;
  create(
    attempt: LinearInstallAttempt & {
      readonly stateHash: string;
      readonly expiresAt: Date;
    },
    now: Date,
  ): Promise<void>;
  /** Spends the attempt at most once; `null` when unknown, spent or expired. */
  consume(stateHash: string, now: Date): Promise<LinearInstallAttempt | null>;
}

export interface LinearInstallStartDeps {
  readonly attempts: LinearInstallAttemptStore;
  readonly installs: LinearAppInstallStore;
  readonly config: () => LinearAppConfig | null;
  readonly redirectUri: () => string | null;
  readonly now?: () => Date;
}

export type LinearInstallStep =
  | { readonly kind: 'install'; readonly authorizeUrl: string }
  | { readonly kind: 'installed' }
  /** "Ask a Linear admin to install the Unstoppable app". */
  | { readonly kind: 'ask_admin' }
  | { readonly kind: 'too_many_attempts' }
  | { readonly kind: 'unavailable' };

/**
 * What follows a member's link in `organizationId`: nothing when the app is
 * installed there, else Linear's install screen for an admin or the
 * "ask an admin" state for everyone else.
 */
export async function continueToLinearInstall(
  input: {
    readonly userId: number;
    readonly organizationId: string;
    readonly viewerAdmin: boolean;
  },
  deps: LinearInstallStartDeps,
): Promise<LinearInstallStep> {
  const config = deps.config();
  const redirectUri = deps.redirectUri();
  if (config === null || redirectUri === null) return { kind: 'unavailable' };
  if (
    await hasEnabledLinearInstall(
      deps.installs,
      input.organizationId,
      config.clientId,
    )
  )
    return { kind: 'installed' };
  if (!input.viewerAdmin) return { kind: 'ask_admin' };
  const now = deps.now?.() ?? new Date();
  if (
    (await deps.attempts.countPending(input.userId, now)) >=
    LINEAR_PENDING_ATTEMPT_CAP
  )
    return { kind: 'too_many_attempts' };
  const state = mintLinkSecret();
  await deps.attempts.create(
    {
      userId: input.userId,
      organizationId: input.organizationId,
      redirectUri,
      stateHash: hashLinkSecret(state),
      expiresAt: new Date(now.getTime() + LINEAR_INSTALL_ATTEMPT_TTL_MS),
    },
    now,
  );
  return {
    kind: 'install',
    authorizeUrl: linearAuthorizeUrl({
      clientId: config.clientId,
      redirectUri,
      state,
      actor: 'app',
      scopes: LINEAR_INSTALL_SCOPES,
      codeChallenge: linearPkce(state, config.clientSecret).challenge,
    }),
  };
}

export type LinearInstallOutcome =
  | 'installed'
  | 'cancelled'
  | 'expired'
  | 'wrong_account'
  | 'org_mismatch'
  | 'unavailable'
  | 'failed';

export interface LinearInstallCallbackDeps {
  readonly attempts: LinearInstallAttemptStore;
  readonly installs: LinearAppInstallStore;
  readonly config: () => LinearAppConfig | null;
  readonly fetch: LinearFetch;
  /** The Bot triggers flag for the session's own account. */
  readonly gateEnabled: () => Promise<boolean>;
  readonly now?: () => Date;
}

function refuse(
  outcome: LinearInstallOutcome,
  reason: string,
): LinearInstallOutcome {
  log.warn('linear.install.refused', { outcome, reason });
  return outcome;
}

/**
 * The scopes an install needs: `read` and `write`. Linear's answer may not
 * list the `app:` scopes; the granted set is stored for later slices to
 * check. An answer that names no scopes granted what the authorize URL asked.
 */
function grantedRequiredScopes(grant: LinearTokenGrant): boolean {
  const granted = grant.scopes;
  return (
    granted === null ||
    LINEAR_REQUIRED_SCOPES.every((scope) => granted.includes(scope))
  );
}

/** Linear's redirect after the admin's consent: saves the install, or why not. */
export async function completeLinearInstall(
  input: {
    readonly params: URLSearchParams;
    readonly sessionUserId: number;
  },
  deps: LinearInstallCallbackDeps,
): Promise<LinearInstallOutcome> {
  const now = deps.now?.() ?? new Date();
  const config = deps.config();
  if (config === null) return refuse('unavailable', 'not_configured');
  const state = input.params.get('state');
  if (!isLinkSecretShape(state)) return refuse('failed', 'state_invalid');
  const attempt = await deps.attempts.consume(hashLinkSecret(state), now);
  if (attempt === null) return refuse('expired', 'attempt_unknown');
  if (attempt.userId !== input.sessionUserId)
    return refuse('wrong_account', 'session_mismatch');
  const linearError = input.params.get('error');
  if (linearError !== null)
    return linearError === 'access_denied'
      ? refuse('cancelled', 'access_denied')
      : refuse('failed', 'linear_error');
  const code = input.params.get('code');
  if (code === null || code === '' || code.length > 512)
    return refuse('failed', 'code_missing');

  const grant = await exchangeLinearCode(deps.fetch, config, {
    code,
    redirectUri: attempt.redirectUri,
    codeVerifier: linearPkce(state, config.clientSecret).verifier,
  });
  if (grant === null) return refuse('failed', 'exchange_failed');
  const viewer = await readLinearViewer(deps.fetch, grant.accessToken);
  if (viewer === null) {
    await revokeLinearToken(deps.fetch, grant.accessToken);
    return refuse('failed', 'identity_unreadable');
  }
  const discard = async (
    outcome: LinearInstallOutcome,
    reason: string,
  ): Promise<LinearInstallOutcome> => {
    // A workspace that already has the app keeps it: revoking a token of a
    // re-consent there could end that working install. A failed lookup also
    // keeps it.
    const installedThere = await hasEnabledLinearInstall(
      deps.installs,
      viewer.organizationId,
      config.clientId,
    ).catch(() => true);
    if (!installedThere) await revokeLinearToken(deps.fetch, grant.accessToken);
    return refuse(outcome, reason);
  };
  if (!viewer.app) return discard('failed', 'actor_not_app');
  if (!(await deps.gateEnabled())) return discard('unavailable', 'gate_off');
  if (!grantedRequiredScopes(grant)) return discard('failed', 'scope_missing');
  if (viewer.organizationId !== attempt.organizationId)
    return discard('org_mismatch', 'organization_mismatch');
  try {
    await saveLinearAppInstall(
      deps.installs,
      {
        organizationId: viewer.organizationId,
        clientId: config.clientId,
        appUserId: viewer.id,
        accessToken: grant.accessToken,
        refreshToken: grant.refreshToken,
        expiresInSeconds: grant.expiresInSeconds,
        scopes: grant.scopes ?? LINEAR_INSTALL_SCOPES,
      },
      now,
    );
  } catch (error) {
    log.error('linear.install.save_failed', {
      error: error instanceof Error ? error.name : 'unknown',
    });
    return discard('failed', 'save_failed');
  }
  log.info('linear.install.installed', {});
  return 'installed';
}
