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

/**
 * The web's first-party Slack worker on a paired computer's Orchestrator
 * (CAN-7604). The session itself is the channel core's
 * (`messaging-channels/core/orchestrator-session.ts`, CAN-9003): this module
 * names Slack's reviewed route and keeps the Slack names its callers use.
 * Its sessions carry a signed v2 delegation naming `slack`, are pooled apart
 * from the hosted MCP tools' sessions, and are held to the Slack profile
 * alone. The computer refuses the message while its Slack gate is off, and
 * refuses the whole session when it predates the v2 delegation.
 */

/** Slack's route: the `slack` first-party profile and its conversations entry. */
export const SLACK_ORCHESTRATOR_ROUTE: ChannelOrchestratorRoute = {
  profile: { firstPartyClient: 'slack' },
  conversationsTarget: HOSTED_SLACK_CONVERSATIONS_TARGET,
};

export {
  replyAfter,
  waitForOrchestratorReply,
  watcherResultCandidates,
} from '@/lib/messaging-channels/core/orchestrator-session';

/** How often a wait reads the turn status, at most. */
export const SLACK_TURN_STATUS_POLL_MS = CHANNEL_TURN_STATUS_POLL_MS;

export type SlackOrchestratorMessage = ChannelOrchestratorMessage;
export type SlackOrchestratorSendReply = ChannelOrchestratorSendReply;
export type SlackOrchestratorWaitResult = ChannelOrchestratorWaitResult;
export type SlackOrchestratorSession = ChannelOrchestratorSession;
export type SlackWaitOptions = ChannelWaitOptions;
export type SlackSessionRefusal = ChannelSessionRefusal;
export type SlackSessionOpenResult = ChannelSessionOpenResult;
export type SlackSessionDeps = ChannelSessionDeps;

/**
 * Holds a Slack session's transport to the Slack profile before anything
 * reaches the wire. The computer enforces the same profile.
 */
export function guardSlackTransport(
  transport: RemoteIpcTransport,
): RemoteIpcTransport {
  return guardChannelTransport(transport, SLACK_ORCHESTRATOR_ROUTE.profile);
}

/** The Slack calls over one guarded session transport. */
export function createSlackOrchestratorSession(
  transport: RemoteIpcTransport,
): SlackOrchestratorSession {
  return createChannelOrchestratorSession(transport, SLACK_ORCHESTRATOR_ROUTE);
}

/**
 * Opens the Slack worker's session to one paired computer. A computer that
 * predates the v2 delegation refuses the handshake, which reads as
 * `host_unreachable`: the worker reports it as a computer that can't take
 * Slack requests yet. The caller releases the session when it is done.
 */
export function openSlackOrchestratorSession(
  input: ChannelSessionTarget,
  deps: SlackSessionDeps = DEFAULT_CHANNEL_SESSION_DEPS,
): Promise<SlackSessionOpenResult> {
  return openChannelOrchestratorSession(input, SLACK_ORCHESTRATOR_ROUTE, deps);
}
