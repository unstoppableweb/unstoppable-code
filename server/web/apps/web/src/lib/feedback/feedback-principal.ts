// Authentication for the feedback endpoints only (CAN-1957).
//
// `/api/v1/feedback/**` was built for the desktop app, which authenticates
// with a `csk_` API key. Mobile and the browser portal hold a Better Auth
// session instead and have no API key at all, which is why turn feedback was
// unreachable from both. Mobile now reaches these endpoints through this
// fallback; the browser portal still does not, but only because its
// `turnFeedback.*` relay methods are unimplemented and `WEB_CAPABILITIES`
// omits the capability — not because of authentication.
//
// `getCurrentCanopyApiUser` is deliberately NOT modified: it gates a large
// slice of `/api/v1`, and admitting sessions there globally would widen
// authorization on routes nobody reviewed for it. The fallback is opt-in and
// only these four route files opt in.

import { hasCanopyApiKeyBearer } from '@/lib/api-keys';
import {
  getCurrentCanopyApiUser,
  type CurrentCanopyApiUser,
} from '@/lib/canopy-api-auth';
import { getCanopyApiUserForWebSession } from '@/lib/plans/plan-web-session';
import { getCurrentSessionUser } from '@/lib/session-user';

export type FeedbackPrincipalResult =
  | { ok: true; user: CurrentCanopyApiUser }
  | { ok: false; status: 401 | 403 | 429; error: string };

/**
 * Message returned once the API-key path has already been exhausted and the
 * SESSION path is what refused. It must not repeat the key path's wording:
 * mobile and the portal render a 4xx `error` verbatim to the user, and telling
 * someone who has never held an API key that theirs is invalid describes a
 * credential they do not have. The 401 *status* is still shared with the key
 * path on purpose — see the note on collapsing the two below.
 */
const AUTHENTICATION_REQUIRED_ERROR = 'Authentication required';

/**
 * Resolve the caller as either an API-key principal (desktop) or a session
 * principal (mobile, browser portal).
 *
 * The session path runs **only on a 401**. A 403 from the key path is a
 * decided refusal — expired key, wrong scope, inactive user — and must not get
 * a second attempt at authorization through another door. Only 401 means "this
 * caller presented no usable API key", which is exactly the session case.
 *
 * The session is gated by `getCurrentSessionUser` before the bridge runs, not
 * by the bridge itself: `getCanopyApiUserForWebSession` checks ACTIVE and
 * anonymous but does **not** enforce the two-factor gate. Skipping that check
 * would let a 2FA-enrolled user who has not satisfied the challenge write
 * feedback, which no other session-authenticated route permits.
 *
 * A session that exists but fails the gate returns 401 — the same *status* the
 * API-key path produced — rather than the gate's own. Both mean
 * "re-authenticate" to the client, and collapsing them keeps the endpoint from
 * reporting which of the two auth paths refused.
 *
 * The MESSAGE is not collapsed with it. The key path's `error` is only
 * returned while the key path is still the one refusing (the `status !== 401`
 * branch). Once the fallback has run, the refusal is about the session, and
 * these callers render a 4xx `error` straight to the user — so a mobile user
 * who has never held an API key must not be told theirs is invalid.
 */
export async function getCurrentFeedbackPrincipal(
  request: Request,
): Promise<FeedbackPrincipalResult> {
  // The key path is skipped outright for a credential that cannot be a key.
  // Mobile and the browser portal are the whole reason this function exists,
  // and neither holds one: mobile sends a session bearer, the portal sends a
  // cookie. Running the key lookup for them cost a Prisma `findUnique` with a
  // three-level include (organizationUsers -> organization,
  // organizationTeamUsers -> organizationTeam) per thumb tap and per
  // chat-open hydration, to reach a `tokenHash` match that cannot exist:
  // every mint of `UserApiKey` goes through `generateApiKey`, which is
  // `csk_`-prefixed.
  //
  // Semantics are unchanged, not merely close. Every 403 outcome of
  // `getCurrentCanopyApiUser` (scope or inactive user) and its expired-key 401
  // are reached only AFTER a row is found, so the sole lookup outcome this
  // skips is `{ status: 401, error: 'Invalid API key' }` — a message the
  // fallback below already replaces with AUTHENTICATION_REQUIRED_ERROR. Its
  // 429 (CAN-8014: too many failed attempts, refused before any lookup) is
  // a decided refusal and is returned as is.
  if (hasCanopyApiKeyBearer(request)) {
    const apiKeyResult = await getCurrentCanopyApiUser(request);
    if (apiKeyResult.ok) {
      return apiKeyResult;
    }
    if (apiKeyResult.status !== 401) {
      return apiKeyResult;
    }
  }

  // Guests stay denied: `getCurrentSessionUser` defaults `allowAnonymous` to
  // false and this caller does not opt in.
  const gate = await getCurrentSessionUser(request);
  if (!gate.ok) {
    return { ok: false, status: 401, error: AUTHENTICATION_REQUIRED_ERROR };
  }

  // `gate.user` is handed straight to the bridge rather than letting it
  // resolve the session a second time. `getCurrentSessionUser` memoizes per
  // request but the bridge does not go through that memo, so without this a
  // session-authenticated POST paid for two Better Auth session reads and two
  // org-including user queries. It also makes the gate's verdict and the
  // returned principal the SAME resolution instead of two independent ones.
  const sessionUser = await getCanopyApiUserForWebSession(request, {
    sessionUser: gate.user,
  });
  if (sessionUser === null) {
    return { ok: false, status: 401, error: AUTHENTICATION_REQUIRED_ERROR };
  }

  return { ok: true, user: sessionUser };
}
