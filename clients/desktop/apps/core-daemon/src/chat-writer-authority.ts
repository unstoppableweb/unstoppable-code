import type { PlatformProcessInspection } from '@canopy/core-runtime';
import {
  listW5RootPresencePeerRecords,
  type W5RootPresencePeerRecord,
} from '@canopy/core-platform/w5-root-presence';
import type { DaemonAgentHostUnavailableReason } from './agent-host-health';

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
      readonly peers: readonly string[];
    };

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

export async function checkDaemonChatWriterAuthority(options: {
  readonly dataRoot: string;
  readonly inspect: (pid: number) => Promise<PlatformProcessInspection>;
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
