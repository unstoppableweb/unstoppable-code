'use client';

import { createContext, useContext, useEffect, useRef, useState } from 'react';
import { useSidebarAiCreditsBalance } from './use-sidebar-ai-credits-balance';
import type { CloudModelGatewayNotice } from '@/lib/cloud/model-catalog-projection';

/**
 * What the cloud chat surface knows about the viewer's wallet, for the
 * composers it hosts. Absent (null) on every other host of the composer, such
 * as a paired desktop's chats, which never read the browser's wallet.
 */
export interface CloudComposerWallet {
  /** Who is signed in, guests included, with the auth generation. */
  readonly identityKey: string;
  /**
   * Whether the viewer's own wallet pays for work in this cloud workspace:
   * true only for a workspace known to be Personal, never for an
   * organization's or one whose owner is not known yet.
   */
  readonly isPersonalWorkspace: (workspaceLocalId: string) => boolean;
  /** Why the selected owner's AI gateway models are missing (CAN-5811). */
  readonly modelGatewayNotice?: CloudModelGatewayNotice;
}

export const CloudComposerWalletContext =
  createContext<CloudComposerWallet | null>(null);

export function useCloudComposerWallet(): CloudComposerWallet | null {
  return useContext(CloudComposerWalletContext);
}

export interface CloudComposerAiCreditsBalanceParams {
  /** Only a Personal cloud chat reads the balance. */
  readonly enabled: boolean;
  readonly identityKey: string;
  /** True while a turn runs; its end re-reads the charged wallet. */
  readonly turnInFlight: boolean;
}

/** How long the meter waits for a first balance read that has not answered. */
export const FIRST_BALANCE_READ_WAIT_MS = 2_000;

export interface CloudComposerAiCreditsBalance {
  /** The balance to show, or null when it is unknown or should not show. */
  readonly credits: number | null;
  /**
   * The balance shows but its first read has not answered yet. The meter
   * waits for it, so the figure never widens a meter already on screen, but
   * no longer than {@link FIRST_BALANCE_READ_WAIT_MS}.
   */
  readonly awaitingFirstRead: boolean;
}

/**
 * The viewer's personal AI Credits balance for a cloud chat's composer. The
 * figure is always the server's: it is re-read when a turn ends (completed,
 * failed or stopped) and on each personal `credit.pool` signal, never
 * estimated locally. The signal stream is open only while a turn runs and
 * through its settlement window.
 */
export function useCloudComposerAiCreditsBalance({
  enabled,
  identityKey,
  turnInFlight,
}: CloudComposerAiCreditsBalanceParams): CloudComposerAiCreditsBalance {
  const { balanceCredits, balanceSettled, refreshAfterTurn } =
    useSidebarAiCreditsBalance(
      enabled ? { kind: 'personal' } : null,
      identityKey,
      { eager: true, realtime: turnInFlight },
    );
  const wasInFlight = useRef({ identityKey, turnInFlight });
  useEffect(() => {
    const ended =
      wasInFlight.current.identityKey === identityKey &&
      wasInFlight.current.turnInFlight &&
      !turnInFlight;
    wasInFlight.current = { identityKey, turnInFlight };
    if (ended && enabled) refreshAfterTurn();
  }, [turnInFlight, enabled, identityKey, refreshAfterTurn]);

  // A read that never answers must not keep the meter off screen.
  const [waitExpiredFor, setWaitExpiredFor] = useState<string | null>(null);
  const waiting = enabled && !balanceSettled;
  useEffect(() => {
    if (!waiting) return undefined;
    const timeout = setTimeout(
      () => setWaitExpiredFor(identityKey),
      FIRST_BALANCE_READ_WAIT_MS,
    );
    return (): void => clearTimeout(timeout);
  }, [waiting, identityKey]);

  return {
    credits: balanceCredits,
    awaitingFirstRead: waiting && waitExpiredFor !== identityKey,
  };
}
