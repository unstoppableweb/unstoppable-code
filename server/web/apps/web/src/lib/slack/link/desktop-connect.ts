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

export const SLACK_DESKTOP_CONNECT_REFUSAL_STATUS: Readonly<
  Record<SlackDesktopConnectRefusal, number>
> = {
  ...MESSAGING_DESKTOP_SETUP_REFUSAL_STATUS,
  too_many_attempts: 429,
};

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

export function prepareSlackDesktopConnect(
  request: Request,
  body: SlackDesktopConnectPrepareRequest,
  deps: DesktopConnectDeps = PRISMA_DEPS,
): Promise<DesktopConnectOutcome<SlackDesktopConnectPrepareResponse>> {
  return prepareDesktopSetup(request, { ...body, channel: 'slack' }, deps);
}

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
