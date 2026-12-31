import { settingsRouteToPath } from '@canopy/protocol/settings/route-paths';
import {
  serializeSlackLinkStateCookie,
  type SlackLinkStartRefusal,
  type SlackLinkStateCookie,
} from './start';

const INTEGRATIONS_PATH = settingsRouteToPath({
  scope: 'account',
  page: 'integrations',
});

const SLACK_AUTHORIZE_PREFIX = 'https://slack.com/';

export type SlackHandoffStart =
  | {
      readonly kind: 'started';
      readonly authorizeUrl: string;
      readonly cookie: SlackLinkStateCookie;
    }
  | { readonly kind: 'refused'; readonly reason: SlackLinkStartRefusal }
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

export function slackHandoffResponse(
  start: SlackHandoffStart,
  origin: URL,
  intent: string,
): Response {
  switch (start.kind) {
    case 'started':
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
