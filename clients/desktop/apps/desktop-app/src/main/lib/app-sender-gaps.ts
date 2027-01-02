import type { ToolsOnMainReason } from '@canopy/core-runtime/node/agent/tools-on-turns';
import type { ChatSendMessageRequest } from '@canopy/desktop-shared/types';
import { parseBotModeOrigins } from '@canopy/protocol/bots/bot-mode-origins';
import { watcherHoldsEgress } from '@canopy/protocol/bots/bot-triggers';
import {
  CORE_CHAT_MESSAGE_SEND_PROJECT_STARTERS_REVISION,
  type CoreChatCoworkStarter,
} from '@canopy/protocol/canopy-core';
import type { DaemonHostChatFeature } from '../canopy-runtime/daemon-host-chat-send';

export type AppSender =
  | 'usage_resume'
  | 'pinned_resume'
  | 'stop_resume'
  | 'restart_resume'
  | 'sign_in_resume'
  | 'tool_sign_in_resume'
  | 'automatic_retry'
  | 'watcher'
  | 'agent_message'
  | 'split_chat'
  | 'schedule'
  | 'merge_or_ci_chat'
  | 'new_chat';

export type AppSenderGap =
  | 'resumes_only_main_turns'
  | 'account_not_named'
  | 'way_to_core_daemon';

export type AppSendMainReason =
  | ToolsOnMainReason
  | AppSenderGap
  | 'pinned_agent'
  | 'starter_unknown'
  | 'tools_not_stated'
  | 'plugins_differ'
  | 'billing_choice_differs';

export const APP_SENDER_GAPS: Readonly<
  Record<AppSender, readonly AppSenderGap[]>
> = {
  usage_resume: [],
  pinned_resume: [],
  sign_in_resume: [],
  restart_resume: [],
  tool_sign_in_resume: [],
  stop_resume: ['resumes_only_main_turns'],
  automatic_retry: [],
  watcher: [],
  agent_message: [],
  split_chat: [],
  schedule: [],
  merge_or_ci_chat: [],
  new_chat: [],
};

export function appSenderOf(
  request: Pick<ChatSendMessageRequest, 'autoResume'>,
  feature: DaemonHostChatFeature | undefined,
  {
    startNowOnly = false,
    pinned = false,
  }: { readonly startNowOnly?: boolean; readonly pinned?: boolean } = {},
): AppSender | undefined {
  if (pinned && feature === 'usage-resume') return 'pinned_resume';
  if (startNowOnly) return 'automatic_retry';
  if (feature === 'watcher-delivery') return 'watcher';
  if (feature !== 'usage-resume') return undefined;
  switch (request.autoResume?.reason) {
    case undefined:
      return 'stop_resume';
    case 'usage_limit':
      return 'usage_resume';
    case 'auth_recovery':
      return 'tool_sign_in_resume';
    case 'authentication':
    case 'provider_sign_in':
      return 'sign_in_resume';
    default:
      return 'restart_resume';
  }
}

const RESUMES: ReadonlySet<AppSender> = new Set([
  'usage_resume',
  'pinned_resume',
  'stop_resume',
  'restart_resume',
  'sign_in_resume',
  'tool_sign_in_resume',
]);

const LEAVES_PLAN_TO_CHAT: ReadonlySet<AppSender> = new Set([
  'watcher',
  'agent_message',
  'usage_resume',
  'pinned_resume',
  'restart_resume',
  'sign_in_resume',
  'tool_sign_in_resume',
]);

export const leavesPlanToChat = (sender: AppSender | undefined): boolean =>
  sender !== undefined && LEAVES_PLAN_TO_CHAT.has(sender);

export const runsUnattended = (sender: AppSender): boolean =>
  sender === 'schedule' || RESUMES.has(sender);

const STATES_TOOLS: ReadonlySet<AppSender> = new Set([
  'usage_resume',
  'pinned_resume',
  'restart_resume',
  'sign_in_resume',
  'tool_sign_in_resume',
  'automatic_retry',
  'watcher',
]);

export const statesToolsInCoreDaemon = (sender: AppSender): boolean =>
  STATES_TOOLS.has(sender);

export function isKnownStarter(
  sender: AppSender,
  request: Pick<
    ChatSendMessageRequest,
    'botModeOrigins' | 'botModeOriginsUnrecorded' | 'watcherFired'
  >,
): boolean {
  if (RESUMES.has(sender)) return true;
  const told = parseBotModeOrigins(request.botModeOrigins);
  return (
    request.botModeOriginsUnrecorded === undefined &&
    told.kind === 'set' &&
    told.origins.length === 0 &&
    !watcherHoldsEgress(request.watcherFired)
  );
}

const PROJECT_STARTERS: ReadonlySet<AppSender> = new Set([
  'watcher',
  'agent_message',
]);

export const DAEMON_SCHEDULE_AGENTS: ReadonlySet<string | undefined> = new Set([
  'claude',
  'codex',
  'cursor',
  'copilot',
  'opencode',
]);

export const isHeldToItsBots = (
  sender: AppSender,
  request: Parameters<typeof isKnownStarter>[1],
): boolean => PROJECT_STARTERS.has(sender) && !isKnownStarter(sender, request);

export function projectStarterRevision(
  sender: AppSender,
  request: Parameters<typeof isKnownStarter>[1],
): number | 'only_in_app' | undefined {
  if (isKnownStarter(sender, request)) return undefined;
  return (!PROJECT_STARTERS.has(sender) && sender !== 'schedule') ||
    request.botModeOriginsUnrecorded !== undefined ||
    (sender === 'watcher' && request.watcherFired === undefined)
    ? 'only_in_app'
    : CORE_CHAT_MESSAGE_SEND_PROJECT_STARTERS_REVISION;
}

const COWORK_STARTERS: ReadonlySet<AppSender> = new Set([
  'watcher',
  'agent_message',
  'schedule',
  'automatic_retry',
]);

export function coworkStarterOf(
  sender: AppSender,
  request: Parameters<typeof isKnownStarter>[1],
): CoreChatCoworkStarter | undefined {
  if (
    !COWORK_STARTERS.has(sender) ||
    request.botModeOriginsUnrecorded !== undefined
  )
    return undefined;
  const told = parseBotModeOrigins(request.botModeOrigins);
  if (told.kind === 'set' && told.origins.length > 0)
    return { kind: 'bot', botModeOrigins: [...told.origins] };
  if (sender === 'automatic_retry')
    return told.kind === 'garbled' ? { kind: 'watcher' } : undefined;
  if (sender !== 'watcher')
    return told.kind === 'set' ? undefined : { kind: 'watcher' };
  const byEmail = watcherHoldsEgress(request.watcherFired);
  return request.watcherFired !== undefined && (told.kind !== 'set' || byEmail)
    ? { kind: 'watcher' }
    : undefined;
}

export function startChoiceKeptBy({
  thinkingLevel,
  owesHistory,
}: {
  readonly thinkingLevel?: string | null;
  readonly owesHistory: boolean;
}): ToolsOnMainReason | undefined {
  if (thinkingLevel === 'persistent') return 'persistent_effort';
  return owesHistory ? 'earlier_messages_owed' : undefined;
}
