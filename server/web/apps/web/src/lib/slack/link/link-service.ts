import { loggerFor } from '@/lib/logger';
import type { OAuthServerIdentity } from '@/lib/oauth-server/issuer';
import type { PolicyToolCatalog } from '@/lib/oauth-server/contract';
import type { SlackLinkConfig } from '@/lib/slack/config';
import { buildSlackConnectionPolicy } from './connection-policy';
import type { SlackLinkStore } from './link-store';
import {
  exchangeSlackOidcCode,
  verifySlackIdToken,
  type SlackOidcDeps,
} from './oidc';
import { hashLinkSecret, isLinkSecretShape, linkSecretsEqual } from './tokens';

const log = loggerFor('slack/link');

export type SlackLinkOutcome =
  | 'linked'
  | 'cancelled'
  | 'not_installed'
  | 'failed'
  | 'expired'
  | 'unavailable'
  | 'forwarded_workspace';

export const SLACK_LINK_OUTCOMES: readonly SlackLinkOutcome[] = [
  'linked',
  'cancelled',
  'not_installed',
  'failed',
  'expired',
  'unavailable',
  'forwarded_workspace',
];

export interface SlackLinkSession {
  readonly userId: number;
  readonly userExternalId: string;
  readonly sessionId: string;
}

export interface SlackLinkCallbackInput {
  readonly params: URLSearchParams;
  readonly stateCookie: string | null;
  readonly session: SlackLinkSession | null;
  readonly now?: Date;
}

export interface SlackLinkCallbackDeps {
  readonly store: SlackLinkStore;
  readonly oidc: SlackOidcDeps;
  readonly config: () => SlackLinkConfig | null;
  readonly gateEnabled: () => Promise<boolean>;
  readonly forwardedTeamIds: () => ReadonlySet<string>;
  readonly identityFor: (brand: string) => OAuthServerIdentity | null;
  readonly catalog: PolicyToolCatalog;
}

export interface SlackLinkCallbackResult {
  readonly outcome: SlackLinkOutcome;
  readonly frontendOrigin: string | null;
  readonly clearCookie: SlackLinkCookieScope | null;
}

export interface SlackLinkCookieScope {
  readonly path: string;
  readonly secure: boolean;
}

type Ids = Readonly<Record<string, string>>;

function refuse(
  outcome: SlackLinkOutcome,
  reason: string,
  frontendOrigin: string | null,
  clearCookie: SlackLinkCookieScope | null,
  ids: Ids = {},
): SlackLinkCallbackResult {
  log.warn('Slack link refused', { outcome, reason, ...ids });
  return { outcome, frontendOrigin, clearCookie };
}

function errorName(error: unknown): string {
  return error instanceof Error &&
    /^[A-Za-z][A-Za-z0-9_.]{0,63}$/.test(error.name)
    ? error.name
    : 'Error';
}

function errorCode(error: unknown): string | undefined {
  if (!(error instanceof Error)) return undefined;
  const code: unknown = Reflect.get(error, 'code');
  return typeof code === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(code)
    ? code
    : undefined;
}

export async function completeSlackLink(
  input: SlackLinkCallbackInput,
  deps: SlackLinkCallbackDeps,
): Promise<SlackLinkCallbackResult> {
  const now = input.now ?? new Date();
  const state = input.params.get('state');

  if (!isLinkSecretShape(state)) {
    return refuse('failed', 'state_invalid', null, null);
  }
  const stateHash = hashLinkSecret(state);
  const attempt = await deps.store.findAttempt(stateHash);
  if (!attempt) return refuse('failed', 'attempt_unknown', null, null);
  const origin = attempt.frontendOrigin;
  const callbackUrl = new URL(attempt.redirectUri);
  const cookieScope: SlackLinkCookieScope = {
    path: callbackUrl.pathname,
    secure: callbackUrl.protocol === 'https:',
  };
  if (attempt.consumedAt !== null) {
    return refuse('failed', 'attempt_consumed', origin, null);
  }
  if (attempt.expiresAt.getTime() <= now.getTime()) {
    return refuse('expired', 'attempt_expired', origin, null);
  }
  if (
    input.stateCookie === null ||
    !linkSecretsEqual(hashLinkSecret(input.stateCookie), stateHash)
  ) {
    return refuse('failed', 'cookie_mismatch', origin, null);
  }
  if (
    input.session === null ||
    input.session.userId !== attempt.userId ||
    input.session.sessionId !== attempt.sessionId
  ) {
    return refuse('failed', 'session_mismatch', origin, null);
  }
  const session = input.session;

  if (!(await deps.store.consumeAttempt(attempt.id, now))) {
    return refuse('failed', 'attempt_race', origin, cookieScope);
  }

  const slackError = input.params.get('error');
  if (slackError !== null) {
    return slackError === 'access_denied'
      ? refuse('cancelled', 'access_denied', origin, cookieScope)
      : refuse('failed', 'slack_error', origin, cookieScope);
  }
  const code = input.params.get('code');
  if (!code) return refuse('failed', 'code_missing', origin, cookieScope);

  const config = deps.config();
  if (!config)
    return refuse('unavailable', 'config_missing', origin, cookieScope);

  const exchanged = await exchangeSlackOidcCode(
    {
      code,
      redirectUri: attempt.redirectUri,
      clientId: config.clientId,
      clientSecret: config.clientSecret,
    },
    deps.oidc,
  );
  if (!exchanged.ok) {
    return refuse(
      'failed',
      exchanged.reason,
      origin,
      cookieScope,
      exchanged.detail === undefined ? {} : { slackError: exchanged.detail },
    );
  }

  const verified = await verifySlackIdToken(
    exchanged.idToken,
    { clientId: config.clientId, nonceHash: attempt.nonceHash, now },
    deps.oidc,
  );
  if (!verified.ok)
    return refuse('failed', verified.reason, origin, cookieScope);
  const slack = verified.identity;
  const ids: Ids = {
    teamId: slack.teamId,
    slackUserId: slack.userId,
    appId: config.appId,
    ...(slack.enterpriseId === null
      ? {}
      : { enterpriseId: slack.enterpriseId }),
  };

  if (deps.forwardedTeamIds().has(slack.teamId)) {
    return refuse(
      'forwarded_workspace',
      'forwarded_workspace',
      origin,
      cookieScope,
      ids,
    );
  }

  if (!(await deps.store.isInstallEnabled(slack.teamId, config.appId))) {
    return refuse('not_installed', 'install_missing', origin, cookieScope, ids);
  }

  const computer = await deps.store.findComputer(attempt.userId, {
    agentRemoteIdentityId: attempt.agentRemoteIdentityId,
  });
  if (!computer || !computer.paired) {
    return refuse('failed', 'computer_unpaired', origin, cookieScope, ids);
  }
  if (!(await deps.gateEnabled())) {
    return refuse('unavailable', 'gate_off', origin, cookieScope, ids);
  }

  const identity = deps.identityFor(attempt.brand);
  if (!identity)
    return refuse('unavailable', 'identity_missing', origin, cookieScope, ids);

  const policy = buildSlackConnectionPolicy(computer.remoteId, deps.catalog);
  if (!policy)
    return refuse('failed', 'policy_over_bound', origin, cookieScope, ids);

  try {
    await deps.store.ensureFirstPartyClient();
  } catch (error) {
    log.error('Slack link client row failed', {
      ...ids,
      errorName: errorName(error),
      ...(errorCode(error) === undefined
        ? {}
        : { errorCode: errorCode(error) }),
    });
    return {
      outcome: 'failed',
      frontendOrigin: origin,
      clearCookie: cookieScope,
    };
  }

  const commit = {
    userId: attempt.userId,
    userExternalId: session.userExternalId,
    appId: config.appId,
    installTeamId: slack.teamId,
    userTeamId: slack.teamId,
    slackUserId: slack.userId,
    enterpriseId: slack.enterpriseId,
    teamName: slack.teamName,
    computer: {
      agentRemoteIdentityId: computer.agentRemoteIdentityId,
      remoteId: computer.remoteId,
    },
    connection: {
      brand: identity.brand,
      resourceUrl: identity.resources.tasks,
      issuerUrl: identity.issuer.issuerUrl,
      redirectUri: attempt.redirectUri,
      policy,
      catalog: deps.catalog,
    },
    now,
  } as const;

  let committed: {
    readonly outcome: SlackLinkOutcome;
    readonly reason: string;
    readonly superseded: number;
  };
  try {
    committed = await deps.store.transaction(async (tx) => {
      await tx.lockSlackUser(
        commit.appId,
        commit.userTeamId,
        commit.slackUserId,
      );
      await tx.lockAccountTeam(commit.userId, commit.installTeamId);
      const client = await tx.readFirstPartyClient();
      if (!client || !client.isEnabled) {
        return {
          outcome: 'unavailable',
          reason: 'client_disabled',
          superseded: 0,
        } as const;
      }
      const active = await tx.findActiveLinks({
        appId: commit.appId,
        userTeamId: commit.userTeamId,
        slackUserId: commit.slackUserId,
        userId: commit.userId,
        installTeamId: commit.installTeamId,
      });
      for (const link of active) await tx.supersede(link.id, now);
      const connection = await tx.createConnection({
        oauthClientId: client.id,
        commit,
      });
      if (!connection.ok) {
        throw new SlackLinkCommitRefusal(connection.error);
      }
      await tx.createLink({ agentConnectionId: connection.id, commit });
      return {
        outcome: 'linked',
        reason: 'linked',
        superseded: active.length,
      } as const;
    });
  } catch (error) {
    log.error('Slack link transaction failed', {
      ...ids,
      errorName: errorName(error),
      ...(errorCode(error) === undefined
        ? {}
        : { errorCode: errorCode(error) }),
    });
    return {
      outcome: 'failed',
      frontendOrigin: origin,
      clearCookie: cookieScope,
    };
  }
  if (committed.outcome !== 'linked') {
    return refuse(
      committed.outcome,
      committed.reason,
      origin,
      cookieScope,
      ids,
    );
  }
  log.info('Slack account linked', {
    ...ids,
    superseded: String(committed.superseded),
  });
  return {
    outcome: 'linked',
    frontendOrigin: origin,
    clearCookie: cookieScope,
  };
}

class SlackLinkCommitRefusal extends Error {
  readonly code: string;

  constructor(code: string) {
    super('Slack link connection was refused');
    this.name = 'SlackLinkCommitRefusal';
    this.code = code;
  }
}
