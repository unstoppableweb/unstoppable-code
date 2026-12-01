// ---------------------------------------------------------------------------
// The desktop's Connect Slack hand-off (CAN-7606): `/slack/connect?intent=…`.
//
// Desktop main opens the browser signed in at this path with a single-use
// connect intent. Where the server can start Sign in with Slack on this
// request (same-origin routing), it does, and the browser goes straight to
// Slack's consent page: no Integrations page renders in between. Otherwise
// (a split deployment, where starting needs the page's own origin) the
// intent goes to Integrations, which redeems it from the page as before.
// ---------------------------------------------------------------------------

import { settingsRouteToPath } from '@canopy/protocol/settings/route-paths';
import {
  serializeSlackLinkStateCookie,
  type SlackLinkStartRefusal,
  type SlackLinkStateCookie,
} from './start';

/** The page the hand-off falls back to and reports outcomes on. */
const INTEGRATIONS_PATH = settingsRouteToPath({
  scope: 'account',
  page: 'integrations',
});

const SLACK_AUTHORIZE_PREFIX = 'https://slack.com/';

/** What trying to start on this request came to. */
export type SlackHandoffStart =
  | {
      readonly kind: 'started';
      readonly authorizeUrl: string;
      readonly cookie: SlackLinkStateCookie;
    }
  | { readonly kind: 'refused'; readonly reason: SlackLinkStartRefusal }
  /** This request can't start the link; the page redeems the intent. */
  | { readonly kind: 'page' };

function redirect(location: string, cookie?: string): Response {
  const headers = new Headers({
    Location: location,
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
  });
  if (cookie !== undefined) headers.append('set-cookie', cookie);
  return new Response(null, { status: 303, headers });
}

function integrations(
  origin: URL,
  params: Readonly<Record<string, string>>,
): Response {
  const target = new URL(INTEGRATIONS_PATH, origin);
  for (const [key, value] of Object.entries(params)) {
    target.searchParams.set(key, value);
  }
  return redirect(target.toString());
}

/**
 * The hand-off's 303: Slack's consent page with the state cookie, or back
 * to Integrations. A spent or foreign intent shows the normal section; a
 * refusal comes back as a `?slack=` outcome the page shows once.
 */
export function slackHandoffResponse(
  start: SlackHandoffStart,
  origin: URL,
  intent: string,
): Response {
  switch (start.kind) {
    case 'started':
      // Only ever Slack's own sign-in; anything else is a failure.
      if (!start.authorizeUrl.startsWith(SLACK_AUTHORIZE_PREFIX)) {
        return integrations(origin, { slack: 'failed' });
      }
      return redirect(
        start.authorizeUrl,
        serializeSlackLinkStateCookie(start.cookie),
      );
    case 'refused':
      return start.reason === 'intent_invalid'
        ? integrations(origin, { slack: 'connect' })
        : integrations(origin, { slack: start.reason });
    case 'page':
      return integrations(origin, { slack: 'connect', intent });
  }
}
