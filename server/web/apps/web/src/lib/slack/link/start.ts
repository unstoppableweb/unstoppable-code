// ---------------------------------------------------------------------------
// Starting Sign in with Slack (CAN-7606): `POST /api/v1/slack/link/start`.
//
// Body `{ remoteId }` (the computer chosen in the panel) or `{ intent }` (a
// desktop Connect Slack intent). Checks run gate and config first, then the
// intent, then the computer, so a gate refusal burns nothing:
// - an intent is consumed in one conditional update and gives its computer;
//   a miss is `intent_invalid` and starts nothing. Once redeemed it stays
//   consumed even if the computer check then fails; the response then
//   carries the intent's `remoteId` so the panel can preselect it;
// - the computer must be in the account's hosted pairing links (paired for
//   agents, not pending removal, with a host key).
// The attempt pins the brand, the frontend origin and the exact callback URL
// from the server's routing decision; state and nonce are 32 random bytes
// each, stored hashed. The state cookie is host-only on the completion host,
// scoped to the callback's public pathname.
// ---------------------------------------------------------------------------

import type { GitHubCloudInstallRouting } from '@/lib/github/cloud-install-state';
import type { SlackLinkConfig } from '@/lib/slack/config';
import {
  SLACK_LINK_ATTEMPT_TTL_MS,
  SLACK_LINK_ATTEMPT_TTL_SECONDS,
} from './attempts';
import type { SlackLinkComputer, SlackLinkStore } from './link-store';
import { buildSlackOidcAuthorizeUrl } from './oidc';
import { hashLinkSecret, mintLinkSecret } from './tokens';

/** The route as mounted inside the pod and on same-origin hosts. */
export const SLACK_LINK_CALLBACK_SAME_ORIGIN_PATH =
  '/api/v1/slack/link/callback';
/** The callback after the backend API base (`/api` or the split prefix). */
export const SLACK_LINK_CALLBACK_ROUTE_SUFFIX = '/v1/slack/link/callback';
/** The state cookie. One name, so a newer attempt in a browser replaces an older one. */
export const SLACK_LINK_STATE_COOKIE = 'canopy_slack_link_state';

export type SlackLinkStartBody =
  | { readonly remoteId: string }
  | { readonly intent: string };

/** Parses the start body: exactly one of `remoteId` or `intent`. */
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
      /** The computer the attempt pinned. */
      readonly remoteId: string;
      readonly cookie: SlackLinkStateCookie;
    }
  | {
      readonly ok: false;
      readonly reason: SlackLinkStartRefusal;
      /** Set only when an intent of this account named the computer. */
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
  /** The request's brand id, or `null` when it has none we can link under. */
  readonly brand: string | null;
  readonly now?: Date;
}

export interface SlackLinkStartDeps {
  readonly store: SlackLinkStore;
  readonly config: () => SlackLinkConfig | null;
  readonly gateEnabled: () => Promise<boolean>;
  /** Whether the brand has an OAuth server identity to hold the connection. */
  readonly brandLinkable: (brand: string) => boolean;
}

/** Serializes the state cookie: host-only, HttpOnly, SameSite=Lax. */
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

/** The cookie that clears the state cookie at `path`. */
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
