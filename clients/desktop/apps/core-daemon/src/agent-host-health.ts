import type { RuntimeService } from '@canopy/core-runtime';
import { isAgentDaemonHostingRequired } from '@canopy/core-runtime/node/agent/hosting';
import type { StorageOwnershipRow } from '@canopy/core-runtime/storage';

/** The agent host's service, and its health check's name either way. */
export const DAEMON_AGENT_HOST_SERVICE = 'core.daemon.agent-host';

/**
 * How this build's daemon agent host composes chat search (CAN-7728): not at
 * all, as a typed refusing stub, or for real over the chat search index.
 */
export type DaemonChatSearchComposition =
  | 'not_composed'
  | 'refusing_stub'
  | 'composed';

/**
 * This build's composition. The slice that composes the real host sets it
 * (CAN-9199 S13 / CAN-7728); the ownership census refuses the agent host row
 * flip unless this is `composed`.
 */
export const DAEMON_CHAT_SEARCH_COMPOSITION: DaemonChatSearchComposition =
  'composed';

/**
 * How this build's daemon chat host composes turn launch attempts (CAN-9909
 * 8-C D5a): `composed` once the composed agent host builds them, so the
 * ownership census can see the agent host row flip lands on composed attempts.
 */
export const DAEMON_CHAT_TURN_ATTEMPTS_COMPOSITION:
  | 'not_composed'
  | 'composed' = 'composed';

/*
 * Whether the daemon serves chat state is not a literal here: the ownership
 * census derives it from `DAEMON_CHAT_HOST_SERVED` (`chat-host.ts`) and
 * refuses the agent host row flip until that names every chat write
 * (CAN-9199, `AGENT_HOST_FLIP_CHAT_OPERATIONS`).
 */

/**
 * Whether the daemon's chat search is fully operational. Returns false for
 * `refusing_stub` — a refusing stub gates live search requests but cannot flip
 * the ownership rows (the census gate requires `composed`). CAN-7085 requires
 * this to return true before Electron main stops serving the chat search index.
 */
export function isAgentHostChatSearchReady(
  rows: readonly StorageOwnershipRow[],
  composition: DaemonChatSearchComposition = DAEMON_CHAT_SEARCH_COMPOSITION,
): boolean {
  return !isAgentDaemonHostingRequired(rows) || composition === 'composed';
}

/**
 * Why a daemon whose ownership rows hand it the agent host serves without
 * one (CAN-6995). Additive: the composing slices add their own reasons.
 */
export const DAEMON_AGENT_HOST_UNAVAILABLE_REASONS = [
  /** This build composes no agent host yet. */
  'not_composed',
  /** The daemon holds no operation ledger here, and a host's turns run as its operations. */
  'no_operation_ledger',
  /** Another daemon in this process holds the chat host ports (one chat host per process). */
  'chat_ports_in_use',
  /**
   * A live peer on the data root may still write chats: its presence record
   * lacks `chatsOwner: 'daemon'` (CAN-6995, `chat-writer-authority.ts`).
   */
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

/**
 * The stand-in for the agent host when it is selected but unavailable:
 * optional, so the runtime reports `degraded` with the typed reason instead
 * of refusing startup, and no chat operation is registered.
 */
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
