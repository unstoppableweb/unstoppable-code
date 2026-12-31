'use client';

import { createContext, useContext, useEffect, useRef, useState } from 'react';
import { useSidebarAiCreditsBalance } from './use-sidebar-ai-credits-balance';
import type { CloudModelGatewayNotice } from '@/lib/cloud/model-catalog-projection';

export interface CloudComposerWallet {
  readonly identityKey: string;
  readonly isPersonalWorkspace: (workspaceLocalId: string) => boolean;
  readonly modelGatewayNotice?: CloudModelGatewayNotice;
}

export const CloudComposerWalletContext =
  createContext<CloudComposerWallet | null>(null);

export function useCloudComposerWallet(): CloudComposerWallet | null {
  return useContext(CloudComposerWalletContext);
}

export interface CloudComposerAiCreditsBalanceParams {
  readonly enabled: boolean;
  readonly identityKey: string;
  readonly turnInFlight: boolean;
}

export const FIRST_BALANCE_READ_WAIT_MS = 2_000;

export interface CloudComposerAiCreditsBalance {
  readonly credits: number | null;
  readonly awaitingFirstRead: boolean;
}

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
