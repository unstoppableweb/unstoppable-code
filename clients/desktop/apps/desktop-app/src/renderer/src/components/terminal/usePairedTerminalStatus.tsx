import { useSyncExternalStore, type ReactNode } from 'react';
import { useStore } from 'zustand';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { TERMINAL_CONNECTION_LOST_SIGNAL } from '@canopy/protocol/terminal';
import type { PairedTerminalInputBlock } from '@/client/paired-terminal-client';
import { pairedSidebarStore } from '@/paired-computers/paired-computers-sidebar-store';
import {
  isPairedAccountUnconfirmed,
  subscribePairedAccountUnconfirmedChange,
} from '@/stores/chat/paired-computer/account-generation';
import {
  pairedComputerConnectionForProject,
  pairedComputerHasCapability,
  usePairedComputerConnectionStore,
} from '@/stores/chat/paired-computer/connection-store';
import { pairedTaskHidesPanelKind } from '@/lib/panels/paired-computer-support';
import { pairedComputerAddress } from '@/stores/remoteControlStore';
import { usePairedTerminalCloseRefusals } from '@/stores/chat/paired-computer/terminal-close-refusals';

export function pairedTerminalBlock(
  session: { readonly live: boolean; readonly signal: string | null },
  unconfirmed: boolean,
  serves: boolean,
  closeRefused = false,
): PairedTerminalInputBlock | 'close-refused' | null {
  if (!session.live && session.signal === TERMINAL_CONNECTION_LOST_SIGNAL)
    return 'gone';
  if (!session.live) return 'exited';
  if (unconfirmed) return 'unconfirmed-account';
  if (closeRefused) return 'close-refused';
  return serves ? null : 'offline';
}

export function usePairedComputerName(
  projectId: string,
  opening = false,
): ReactNode {
  const deviceId = pairedComputerAddress(projectId)?.deviceId;
  const name = useStore(pairedSidebarStore, (state) =>
    deviceId === undefined ? undefined : state.structures.get(deviceId)?.name,
  );
  const fallback = opening ? 'That computer' : 'that computer';
  return <span className={REPLAY_BLOCK_CLASS}>{name ?? fallback}</span>;
}

export function usePairedTerminalUpdateLabel(worktreeKey: string): ReactNode {
  const [projectId = ''] = worktreeKey.split('/', 1);
  const connected = usePairedComputerConnectionStore(
    (state) =>
      pairedComputerConnectionForProject(state, projectId)?.state.status ===
      'connected',
  );
  const computer = usePairedComputerName(projectId);
  if (!connected || !pairedTaskHidesPanelKind(worktreeKey, 'terminal'))
    return null;
  return <>Update {computer} to use its terminal here</>;
}

export function usePairedTerminalStatus(
  projectId: string,
  session:
    | { readonly live: boolean; readonly signal: string | null }
    | undefined,
  terminalId?: string,
): ReactNode {
  const deviceId = pairedComputerAddress(projectId)?.deviceId;
  const unconfirmed = useSyncExternalStore(
    subscribePairedAccountUnconfirmedChange,
    isPairedAccountUnconfirmed,
  );
  const serves = usePairedComputerConnectionStore((state) =>
    pairedComputerHasCapability(state, projectId, 'terminal'),
  );
  const closeRefused = usePairedTerminalCloseRefusals(
    (state) => terminalId !== undefined && state.refused.has(terminalId),
  );
  const computer = usePairedComputerName(projectId);
  const opening = usePairedComputerName(projectId, true);
  if (deviceId === undefined) return null;
  const block =
    session === undefined
      ? closeRefused && (unconfirmed ? 'unconfirmed-account' : 'close-refused')
      : pairedTerminalBlock(session, unconfirmed, serves, closeRefused);
  switch (block) {
    case 'gone':
      return <>This terminal is no longer on {computer}.</>;
    case 'exited':
      return <>This shell ended on {computer}.</>;
    case 'unconfirmed-account':
      return closeRefused
        ? 'Checking your account.'
        : "Checking your account. You can type here again once it's confirmed.";
    case 'close-refused':
      return serves ? (
        <>
          This terminal may still be open on {computer}. Close the tab to try
          again.
        </>
      ) : (
        <>
          {opening} is offline, so this terminal may still be open there. Close
          the tab again once it reconnects.
        </>
      );
    case 'offline':
      return (
        <>
          {opening} is offline. Its last output stays here, and you can type
          again when it reconnects.
        </>
      );
    default:
      return null;
  }
}
