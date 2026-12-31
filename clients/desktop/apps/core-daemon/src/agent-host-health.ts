import type { RuntimeService } from '@canopy/core-runtime';
import { isAgentDaemonHostingRequired } from '@canopy/core-runtime/node/agent/hosting';
import type { StorageOwnershipRow } from '@canopy/core-runtime/storage';

export const DAEMON_AGENT_HOST_SERVICE = 'core.daemon.agent-host';

export type DaemonChatSearchComposition =
  | 'not_composed'
  | 'refusing_stub'
  | 'composed';

export const DAEMON_CHAT_SEARCH_COMPOSITION: DaemonChatSearchComposition =
  'composed';

export const DAEMON_CHAT_TURN_ATTEMPTS_COMPOSITION:
  | 'not_composed'
  | 'composed' = 'composed';

export function isAgentHostChatSearchReady(
  rows: readonly StorageOwnershipRow[],
  composition: DaemonChatSearchComposition = DAEMON_CHAT_SEARCH_COMPOSITION,
): boolean {
  return !isAgentDaemonHostingRequired(rows) || composition === 'composed';
}

export const DAEMON_AGENT_HOST_UNAVAILABLE_REASONS = [
  'not_composed',
  'no_operation_ledger',
  'chat_ports_in_use',
  'peer_chat_writer',
] as const;

export type DaemonAgentHostUnavailableReason =
  (typeof DAEMON_AGENT_HOST_UNAVAILABLE_REASONS)[number];

const MESSAGES: Record<DaemonAgentHostUnavailableReason, string> = {
  not_composed:
    'The ownership rows hand chats to this daemon, but this build composes no agent host, so it serves none.',
  no_operation_ledger:
    'The ownership rows hand chats to this daemon, but it holds no operation ledger here, so it serves no agent host.',
  chat_ports_in_use:
    'The ownership rows hand chats to this daemon, but another daemon in this process holds the chat host ports, so it serves no agent host.',
  peer_chat_writer:
    'The ownership rows hand chats to this daemon, but another process on this data root may still write chats, so it serves no agent host.',
};

export function unavailableDaemonAgentHostService(
  reason: DaemonAgentHostUnavailableReason,
): RuntimeService {
  return {
    name: DAEMON_AGENT_HOST_SERVICE,
    plane: 'core',
    required: false,
    health: () => ({
      name: DAEMON_AGENT_HOST_SERVICE,
      status: 'warn',
      message: MESSAGES[reason],
      reason,
    }),
  };
}
