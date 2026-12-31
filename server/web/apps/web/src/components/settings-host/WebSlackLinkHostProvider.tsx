'use client';

import type { JSX, ReactNode } from 'react';
import {
  SlackLinkHostProvider,
  type SlackLinkHostPorts,
  type SlackLinkStartRefusal,
  type SlackLinkStartRequest,
  type SlackLinkStartResult,
} from '@canopy/ui-app/settings/slack/slack-settings-host';
import { fetchBackendUrl } from '@/lib/backend-api/base';

const START_PATH = '/v1/slack/link/start';
const INTENT_PARAM = 'intent';

const KNOWN_REFUSALS: readonly SlackLinkStartRefusal[] = [
  'unavailable',
  'intent_invalid',
  'computer_not_paired',
  'too_many_attempts',
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function refusalOf(value: unknown): SlackLinkStartRefusal {
  return KNOWN_REFUSALS.find((refusal) => refusal === value) ?? 'failed';
}

async function startLink(
  request: SlackLinkStartRequest,
): Promise<SlackLinkStartResult> {
  let body: unknown;
  let ok: boolean;
  try {
    const response = await fetchBackendUrl(START_PATH, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      cache: 'no-store',
      body: JSON.stringify(request),
    });
    ok = response.ok;
    body = await response.json().catch((): unknown => null);
  } catch {
    return { ok: false, reason: 'failed' };
  }
  if (!isRecord(body)) return { ok: false, reason: 'failed' };
  if (ok) {
    const url = body.authorizeUrl;
    if (typeof url !== 'string' || !url.startsWith('https://slack.com/'))
      return { ok: false, reason: 'failed' };
    return { ok: true, authorizeUrl: url };
  }
  const remoteId = body.remoteId;
  return {
    ok: false,
    reason: refusalOf(body.error),
    ...(typeof remoteId === 'string' && remoteId !== '' ? { remoteId } : {}),
  };
}

function takeConnectIntent(): string | null {
  const url = new URL(window.location.href);
  const intent = url.searchParams.get(INTENT_PARAM);
  if (intent === null) return null;
  url.searchParams.delete(INTENT_PARAM);
  window.history.replaceState(window.history.state, '', url.toString());
  return intent === '' ? null : intent;
}

export const WEB_SLACK_LINK_PORTS: SlackLinkHostPorts = {
  kind: 'inline',
  startLink,
  followAuthorizeUrl: (url): void => {
    window.location.assign(url);
  },
  takeConnectIntent,
};

export function WebSlackLinkHostProvider({
  children,
}: {
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <SlackLinkHostProvider ports={WEB_SLACK_LINK_PORTS}>
      {children}
    </SlackLinkHostProvider>
  );
}
