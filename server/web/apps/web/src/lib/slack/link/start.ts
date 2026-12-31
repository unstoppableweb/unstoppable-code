import type { GitHubCloudInstallRouting } from '@/lib/github/cloud-install-state';
import type { SlackLinkConfig } from '@/lib/slack/config';
import {
  SLACK_LINK_ATTEMPT_TTL_MS,
  SLACK_LINK_ATTEMPT_TTL_SECONDS,
} from './attempts';
import type { SlackLinkComputer, SlackLinkStore } from './link-store';
import { buildSlackOidcAuthorizeUrl } from './oidc';
import { hashLinkSecret, mintLinkSecret } from './tokens';

export const SLACK_LINK_CALLBACK_SAME_ORIGIN_PATH =
  '/api/v1/slack/link/callback';
export const SLACK_LINK_CALLBACK_ROUTE_SUFFIX = '/v1/slack/link/callback';
export const SLACK_LINK_STATE_COOKIE = 'canopy_slack_link_state';

export type SlackLinkStartBody =
  | { readonly remoteId: string }
  | { readonly intent: string };

export function parseSlackLinkStartBody(
  value: unknown,
): SlackLinkStartBody | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  const keys = Object.keys(value);
  if (keys.length !== 1) return null;
  const remoteId: unknown = Reflect.get(value, 'remoteId');
  const intent: unknown = Reflect.get(value, 'intent');
  if (
    typeof remoteId === 'string' &&
    remoteId.length > 0 &&
    remoteId.length <= 64
  ) {
    return { remoteId };
  }
  if (typeof intent === 'string' && intent.length > 0 && intent.length <= 128) {
    return { intent };
  }
  return null;
}

export type SlackLinkStartRefusal =
  | 'unavailable'
  | 'intent_invalid'
  | 'computer_not_paired'
  | 'too_many_attempts';

export type SlackLinkStartResult =
  | {
      readonly ok: true;
      readonly authorizeUrl: string;
      readonly remoteId: string;
      readonly cookie: SlackLinkStateCookie;
    }
  | {
      readonly ok: false;
      readonly reason: SlackLinkStartRefusal;
      readonly remoteId?: string;
    };

export interface SlackLinkStateCookie {
  readonly name: string;
  readonly value: string;
  readonly path: string;
  readonly maxAgeSeconds: number;
  readonly secure: boolean;
}

export interface SlackLinkStartInput {
  readonly userId: number;
  readonly sessionId: string;
  readonly body: SlackLinkStartBody;
  readonly routing: GitHubCloudInstallRouting;
  readonly brand: string | null;
  readonly now?: Date;
}

export interface SlackLinkStartDeps {
  readonly store: SlackLinkStore;
  readonly config: () => SlackLinkConfig | null;
  readonly gateEnabled: () => Promise<boolean>;
  readonly brandLinkable: (brand: string) => boolean;
}

export function serializeSlackLinkStateCookie(
  cookie: SlackLinkStateCookie,
): string {
  return [
    `${cookie.name}=${cookie.value}`,
    `Path=${cookie.path}`,
    `Max-Age=${cookie.maxAgeSeconds}`,
    'HttpOnly',
    'SameSite=Lax',
    ...(cookie.secure ? ['Secure'] : []),
  ].join('; ');
}

export function clearSlackLinkStateCookie(
  path: string,
  secure: boolean,
): string {
  return serializeSlackLinkStateCookie({
    name: SLACK_LINK_STATE_COOKIE,
    value: '',
    path,
    maxAgeSeconds: 0,
    secure,
  });
}

async function chooseComputer(
  input: SlackLinkStartInput,
  deps: SlackLinkStartDeps,
  now: Date,
): Promise<
  | { readonly ok: true; readonly computer: SlackLinkComputer }
  | {
      readonly ok: false;
      readonly reason: SlackLinkStartRefusal;
      readonly remoteId?: string;
    }
> {
  if ('intent' in input.body) {
    const redeemed = await deps.store.redeemIntent(
      input.userId,
      input.body.intent,
      now,
    );
    if (!redeemed.ok) return { ok: false, reason: 'intent_invalid' };
    const computer = await deps.store.findComputer(input.userId, {
      agentRemoteIdentityId: redeemed.agentRemoteIdentityId,
    });
    if (!computer) return { ok: false, reason: 'computer_not_paired' };
    if (!computer.paired) {
      return {
        ok: false,
        reason: 'computer_not_paired',
        remoteId: computer.remoteId,
      };
    }
    return { ok: true, computer };
  }
  const computer = await deps.store.findComputer(input.userId, {
    remoteId: input.body.remoteId,
  });
  if (!computer || !computer.paired) {
    return { ok: false, reason: 'computer_not_paired' };
  }
  return { ok: true, computer };
}

export async function startSlackLink(
  input: SlackLinkStartInput,
  deps: SlackLinkStartDeps,
): Promise<SlackLinkStartResult> {
  const now = input.now ?? new Date();
  const config = deps.config();
  if (
    !config ||
    input.brand === null ||
    !deps.brandLinkable(input.brand) ||
    !(await deps.gateEnabled())
  ) {
    return { ok: false, reason: 'unavailable' };
  }

  const chosen = await chooseComputer(input, deps, now);
  if (!chosen.ok) return chosen;

  const redirectUri = new URL(
    input.routing.completionPath,
    input.routing.completionOrigin,
  ).toString();
  const state = mintLinkSecret();
  const nonce = mintLinkSecret();
  const created = await deps.store.createAttempt(
    {
      stateHash: hashLinkSecret(state),
      nonceHash: hashLinkSecret(nonce),
      userId: input.userId,
      sessionId: input.sessionId,
      brand: input.brand,
      frontendOrigin: input.routing.frontendOrigin,
      redirectUri,
      agentRemoteIdentityId: chosen.computer.agentRemoteIdentityId,
      expiresAt: new Date(now.getTime() + SLACK_LINK_ATTEMPT_TTL_MS),
    },
    now,
  );
  if (!created.ok) {
    return 'intent' in input.body
      ? {
          ok: false,
          reason: created.reason,
          remoteId: chosen.computer.remoteId,
        }
      : { ok: false, reason: created.reason };
  }
  return {
    ok: true,
    authorizeUrl: buildSlackOidcAuthorizeUrl({
      clientId: config.clientId,
      redirectUri,
      state,
      nonce,
    }),
    remoteId: chosen.computer.remoteId,
    cookie: {
      name: SLACK_LINK_STATE_COOKIE,
      value: state,
      path: new URL(redirectUri).pathname,
      maxAgeSeconds: SLACK_LINK_ATTEMPT_TTL_SECONDS,
      secure: new URL(redirectUri).protocol === 'https:',
    },
  };
}
