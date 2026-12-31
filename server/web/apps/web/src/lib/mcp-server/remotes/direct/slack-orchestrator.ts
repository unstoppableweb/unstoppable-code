import 'server-only';
import type { RemoteIpcTransport } from '@canopy/protocol/remote-control';
import { HOSTED_SLACK_CONVERSATIONS_TARGET } from '@canopy/protocol/remote-control/channels';
import {
  CHANNEL_TURN_STATUS_POLL_MS,
  createChannelOrchestratorSession,
  DEFAULT_CHANNEL_SESSION_DEPS,
  guardChannelTransport,
  openChannelOrchestratorSession,
  type ChannelOrchestratorMessage,
  type ChannelOrchestratorRoute,
  type ChannelOrchestratorSendReply,
  type ChannelOrchestratorSession,
  type ChannelOrchestratorWaitResult,
  type ChannelSessionDeps,
  type ChannelSessionOpenResult,
  type ChannelSessionRefusal,
  type ChannelSessionTarget,
  type ChannelWaitOptions,
} from '@/lib/messaging-channels/core/orchestrator-session';

export const SLACK_ORCHESTRATOR_ROUTE: ChannelOrchestratorRoute = {
  profile: { firstPartyClient: 'slack' },
  conversationsTarget: HOSTED_SLACK_CONVERSATIONS_TARGET,
};

export {
  replyAfter,
  waitForOrchestratorReply,
  watcherResultCandidates,
} from '@/lib/messaging-channels/core/orchestrator-session';

export const SLACK_TURN_STATUS_POLL_MS = CHANNEL_TURN_STATUS_POLL_MS;

export type SlackOrchestratorMessage = ChannelOrchestratorMessage;
export type SlackOrchestratorSendReply = ChannelOrchestratorSendReply;
export type SlackOrchestratorWaitResult = ChannelOrchestratorWaitResult;
export type SlackOrchestratorSession = ChannelOrchestratorSession;
export type SlackWaitOptions = ChannelWaitOptions;
export type SlackSessionRefusal = ChannelSessionRefusal;
export type SlackSessionOpenResult = ChannelSessionOpenResult;
export type SlackSessionDeps = ChannelSessionDeps;

export function guardSlackTransport(
  transport: RemoteIpcTransport,
): RemoteIpcTransport {
  return guardChannelTransport(transport, SLACK_ORCHESTRATOR_ROUTE.profile);
}

export function createSlackOrchestratorSession(
  transport: RemoteIpcTransport,
): SlackOrchestratorSession {
  return createChannelOrchestratorSession(transport, SLACK_ORCHESTRATOR_ROUTE);
}

export function openSlackOrchestratorSession(
  input: ChannelSessionTarget,
  deps: SlackSessionDeps = DEFAULT_CHANNEL_SESSION_DEPS,
): Promise<SlackSessionOpenResult> {
  return openChannelOrchestratorSession(input, SLACK_ORCHESTRATOR_ROUTE, deps);
}
