/**
 * Whether the daemon chat host may become the chat writer (CAN-6995, chat
 * host design §2.3 item 2).
 *
 * The compiled rows keep one build's daemon and clients in agreement, but
 * not two builds: an older desktop beside a newer daemon still writes chats
 * in process. Every host process on a data root leaves a W5 root presence
 * record, and a build whose rows hand chats to the daemon marks its record
 * `chatsOwner: 'daemon'`. The chat host's start is to call
 * {@link checkDaemonChatWriterAuthority} and, on a refusal, serve
 * `unavailableDaemonAgentHostService('peer_chat_writer')` instead of
 * composing chat writers. That call lands with the chat host composition
 * (`chat-host.ts`); until then no daemon chat writer exists, and the daemon
 * principal is refused by the rows in any case.
 *
 * Trust: a peer is excused only by its own marker or by being a daemon.
 * A record that can't be read or verified (`unknown`) counts as a writer,
 * so this fails closed. Presence records are advisory, self-declared and
 * read once at start. A peer that starts later is stopped by the chat
 * scope's writer lock (`writer-lock.ts`) only if its build has that lock
 * (CAN-6995 and later); an older build starting after the check is the
 * residual mixed-build risk.
 */
import type { PlatformProcessInspection } from '@canopy/core-runtime';
import {
  listW5RootPresencePeerRecords,
  type W5RootPresencePeerRecord,
} from '@canopy/core-platform/w5-root-presence';
import type { DaemonAgentHostUnavailableReason } from './agent-host-health';

/** A live peer that may still write chats, as its presence label names it. */
export type DaemonChatWriterPeer = Pick<
  W5RootPresencePeerRecord,
  'hostKind' | 'daemonChatsOwner'
>;

export type DaemonChatWriterAuthority =
  | { readonly kind: 'admitted' }
  | {
      readonly kind: 'refused';
      readonly reason: Extract<
        DaemonAgentHostUnavailableReason,
        'peer_chat_writer'
      >;
      /** The host kinds of the peers that may still write chats. */
      readonly peers: readonly string[];
    };

/**
 * The decision over the other live peers on the data root. Only another
 * daemon (one per root: the startup claim and W5 root presence admission in
 * `daemon.ts` refuse a second daemon on a data root) and a peer carrying
 * `chatsOwner: 'daemon'` are no chat writers.
 */
export function evaluateDaemonChatWriterAuthority(
  peers: readonly DaemonChatWriterPeer[],
): DaemonChatWriterAuthority {
  const writers = peers
    .filter(
      ({ hostKind, daemonChatsOwner }) =>
        hostKind !== 'daemon' && !daemonChatsOwner,
    )
    .map(({ hostKind }) => hostKind);
  return writers.length === 0
    ? { kind: 'admitted' }
    : { kind: 'refused', reason: 'peer_chat_writer', peers: writers };
}

/** Reads the data root's live presence peers and decides. */
export async function checkDaemonChatWriterAuthority(options: {
  readonly dataRoot: string;
  readonly inspect: (pid: number) => Promise<PlatformProcessInspection>;
  /** Test seam: the peers, instead of the presence records. */
  readonly peers?: () => Promise<readonly DaemonChatWriterPeer[]>;
}): Promise<DaemonChatWriterAuthority> {
  const peers = options.peers
    ? await options.peers()
    : await listW5RootPresencePeerRecords({
        dataRoot: options.dataRoot,
        inspect: options.inspect,
      });
  return evaluateDaemonChatWriterAuthority(peers);
}
