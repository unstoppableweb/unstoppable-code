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
  pairedComputerHasCapability,
  usePairedComputerConnectionStore,
} from '@/stores/chat/paired-computer/connection-store';
import { pairedComputerAddress } from '@/stores/remoteControlStore';

/**
 * Why a paired terminal takes no input, in the paired client's own order
 * (`inputBlocked`): gone, ended, the account being checked, offline.
 */
export function pairedTerminalBlock(
  session: { readonly live: boolean; readonly signal: string | null },
  unconfirmed: boolean,
  serves: boolean,
): PairedTerminalInputBlock | null {
  if (!session.live && session.signal === TERMINAL_CONNECTION_LOST_SIGNAL)
    return 'gone';
  if (!session.live) return 'exited';
  if (unconfirmed) return 'unconfirmed-account';
  return serves ? null : 'offline';
}

/**
 * What a task's terminal on another computer shows over its pane while it
 * takes no input (CAN-7779), or null when it does or isn't paired. The
 * computer's name is blocked in session replay, as everywhere it shows.
 */
export function usePairedTerminalStatus(
  projectId: string,
  session:
    | { readonly live: boolean; readonly signal: string | null }
    | undefined,
): ReactNode {
  const deviceId = pairedComputerAddress(projectId)?.deviceId;
  const unconfirmed = useSyncExternalStore(
    subscribePairedAccountUnconfirmedChange,
    isPairedAccountUnconfirmed,
  );
  const serves = usePairedComputerConnectionStore((state) =>
    pairedComputerHasCapability(state, projectId, 'terminal'),
  );
  const name = useStore(pairedSidebarStore, (state) =>
    deviceId === undefined ? undefined : state.structures.get(deviceId)?.name,
  );
  if (deviceId === undefined || session === undefined) return null;
  const computer = (
    <span className={REPLAY_BLOCK_CLASS}>{name ?? 'that computer'}</span>
  );
  switch (pairedTerminalBlock(session, unconfirmed, serves)) {
    case 'gone':
      return <>This terminal is no longer on {computer}.</>;
    case 'exited':
      return <>This shell ended on {computer}.</>;
    case 'unconfirmed-account':
      return "Checking your account. You can type here again once it's confirmed.";
    case 'offline':
      return (
        <>
          {computer} is offline. Its last output stays here, and you can type
          again when it reconnects.
        </>
      );
    default:
      return null;
  }
}
