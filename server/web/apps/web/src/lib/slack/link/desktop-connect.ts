// ---------------------------------------------------------------------------
// Desktop Connect Slack (CAN-7606, plan 5b, web side).
//
// Desktop main calls two routes with its own `csk_` key. Neither has a
// browser-session or CSRF path: the key is the only credential.
//
// - prepare: the messaging desktop setup's prepare for Slack (ownership and
//   hosted admission, nothing taken), answering the hosted root relay device.
// - desktop-connect: the messaging desktop setup for Slack (pairs this
//   computer for agents when it isn't paired, or when the desktop asks to
//   repair), then mints a single-use connect intent for the computer.
//
// The checks and the pairing live in `messaging-channels/desktop-setup`,
// shared by every channel; only the intent is Slack's. A current desktop
// sets itself up through the shared routes first and calls desktop-connect
// once paired, which then only mints the intent. A desktop released before
// the shared routes calls these two alone.
// ---------------------------------------------------------------------------

import 'server-only';
import type {
  SlackDesktopConnectPrepareRequest,
  SlackDesktopConnectPrepareResponse,
  SlackDesktopConnectRefusal,
  SlackDesktopConnectRequest,
  SlackDesktopConnectResponse,
} from '@canopy/protocol/slack-link';
import { loggerFor } from '@/lib/logger';
import {
  MESSAGING_DESKTOP_SETUP_REFUSAL_STATUS,
  PRISMA_DESKTOP_SETUP_DEPS,
  prepareDesktopSetup,
  setUpDesktopForChannel,
  type DesktopSetupDeps,
  type DesktopSetupOutcome,
} from '@/lib/messaging-channels/desktop-setup/service';
import { prisma } from '@/lib/prisma';
import { mintChannelSlackConnectIntent } from '../channel-tables/links';

const log = loggerFor('slack/link/desktop-connect');

export type DesktopConnectOutcome<T> = DesktopSetupOutcome<
  T,
  SlackDesktopConnectRefusal
>;

/** HTTP status for each refusal the two routes answer. */
export const SLACK_DESKTOP_CONNECT_REFUSAL_STATUS: Readonly<
  Record<SlackDesktopConnectRefusal, number>
> = {
  ...MESSAGING_DESKTOP_SETUP_REFUSAL_STATUS,
  too_many_attempts: 429,
};

/** The shared setup's dependencies, and Slack's intent. */
export interface DesktopConnectDeps extends DesktopSetupDeps {
  readonly mintIntent: (input: {
    userId: number;
    agentRemoteIdentityId: number;
  }) => ReturnType<typeof mintChannelSlackConnectIntent>;
}

const PRISMA_DEPS: DesktopConnectDeps = {
  ...PRISMA_DESKTOP_SETUP_DEPS,
  mintIntent: (input) => mintChannelSlackConnectIntent(prisma, input),
};

/** `POST /api/v1/slack/link/desktop-connect/prepare`. */
export function prepareSlackDesktopConnect(
  request: Request,
  body: SlackDesktopConnectPrepareRequest,
  deps: DesktopConnectDeps = PRISMA_DEPS,
): Promise<DesktopConnectOutcome<SlackDesktopConnectPrepareResponse>> {
  return prepareDesktopSetup(request, { ...body, channel: 'slack' }, deps);
}

/** `POST /api/v1/slack/link/desktop-connect`. */
export async function runSlackDesktopConnect(
  request: Request,
  body: SlackDesktopConnectRequest,
  deps: DesktopConnectDeps = PRISMA_DEPS,
): Promise<DesktopConnectOutcome<SlackDesktopConnectResponse>> {
  try {
    const setUp = await setUpDesktopForChannel(
      request,
      { ...body, channel: 'slack' },
      deps,
    );
    if (!setUp.ok) return setUp;
    const minted = await deps.mintIntent({
      userId: setUp.value.user.id,
      agentRemoteIdentityId: setUp.value.identity.id,
    });
    if (!minted.ok) return { ok: false, refusal: minted.reason };
    return { ok: true, value: { intent: minted.intent } };
  } catch (error) {
    log.warn('slack.desktop_connect.failed', {
      errorName: error instanceof Error ? error.name : typeof error,
    });
    return { ok: false, refusal: 'unavailable' };
  }
}
