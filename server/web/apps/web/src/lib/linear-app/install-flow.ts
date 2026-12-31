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

export const LINEAR_INSTALL_ATTEMPT_TTL_MS = 10 * 60_000;
export const LINEAR_PENDING_ATTEMPT_CAP = 5;

export const LINEAR_INSTALL_SCOPES = [
  'read',
  'write',
  'app:assignable',
  'app:mentionable',
] as const;

const LINEAR_REQUIRED_SCOPES = ['read', 'write'] as const;

export interface LinearInstallAttempt {
  readonly userId: number;
  readonly organizationId: string;
  readonly redirectUri: string;
}

export interface LinearInstallAttemptStore {
  countPending(userId: number, now: Date): Promise<number>;
  create(
    attempt: LinearInstallAttempt & {
      readonly stateHash: string;
      readonly expiresAt: Date;
    },
    now: Date,
  ): Promise<void>;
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
  | { readonly kind: 'ask_admin' }
  | { readonly kind: 'too_many_attempts' }
  | { readonly kind: 'unavailable' };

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

function grantedRequiredScopes(grant: LinearTokenGrant): boolean {
  const granted = grant.scopes;
  return (
    granted === null ||
    LINEAR_REQUIRED_SCOPES.every((scope) => granted.includes(scope))
  );
}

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
