import { useEffect, useMemo, useRef, useState } from 'react';
import {
  DEFAULT_CHAT_PROJECT_ID,
  STANDALONE_CHAT_PROJECT_ID,
} from '@canopy/desktop-shared/types';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import type { CanopyCloudAiCreditsState } from '@canopy/desktop-shared/types';
import { CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT } from '@canopy/desktop-shared/constants/canopy-cloud';
import { chatAiCreditsScope } from '@/lib/aiCreditsScope';
import { mayChangeCanopyCloudIdentity } from '@/lib/canopyCloudAccountChange';
import { useProjectsStore } from '@/stores/projectsStore';
import { useWorkspaceContextStore } from '@/stores/workspaceContextStore';
import {
  invalidateAiCreditsUsageCache,
  refreshAiCreditsAfterChargedTurn,
  useAiCreditsUsage,
} from './useAiCreditsUsage';

export interface ComposerAiCreditsTarget {
  readonly projectId?: string;
  readonly worktreeId?: string;
  readonly chatId?: string;
}

const NAVIGATION_OWNED_PROJECT_IDS: ReadonlySet<string> = new Set([
  STANDALONE_CHAT_PROJECT_ID,
  DEFAULT_CHAT_PROJECT_ID,
]);

export function useComposerWorkIsPersonal(
  projectId: string | undefined,
): boolean {
  const navigationPersonal = useWorkspaceContextStore(
    (store) => store.hydrated && store.state.context.kind === 'personal',
  );
  const projectOwner = useProjectsStore((store) => {
    if (projectId === undefined) return 'navigation';
    const project = store.projects.find(
      (candidate) => candidate.id === projectId,
    );
    if (project) return project.owner === undefined ? 'personal' : 'org';
    return 'unknown';
  });
  if (projectId !== undefined && isBotProjectId(projectId)) return true;
  if (projectOwner === 'personal') return true;
  if (projectOwner === 'navigation') return navigationPersonal;
  if (
    projectOwner === 'unknown' &&
    projectId !== undefined &&
    NAVIGATION_OWNED_PROJECT_IDS.has(projectId)
  ) {
    return navigationPersonal;
  }
  return false;
}

export function personalWalletCredits(
  state: CanopyCloudAiCreditsState | null,
): number | null {
  if (!state?.connected || state.noUdAccount || state.error) return null;
  const balance = state.balance;
  if (!balance || !Number.isFinite(balance.credits) || balance.credits < 0) {
    return null;
  }
  if (balance.orgPool || balance.orgFundingAvailable === true) return null;
  return balance.credits;
}

export interface ComposerAiCreditsBalance {
  readonly credits: number | null;
  readonly pending: boolean;
}

export function useComposerAiCreditsBalance({
  target,
  aiCreditsRouted,
  aiCreditsBilled,
  turnActive,
}: {
  readonly target: ComposerAiCreditsTarget;
  readonly aiCreditsRouted: boolean;
  readonly aiCreditsBilled: boolean;
  readonly turnActive: boolean;
}): ComposerAiCreditsBalance {
  const personal = useComposerWorkIsPersonal(target.projectId);
  const eligible = aiCreditsBilled && personal;
  const { projectId, worktreeId, chatId } = target;
  const scope = useMemo(
    () => chatAiCreditsScope(projectId, worktreeId, chatId),
    [projectId, worktreeId, chatId],
  );
  const { state, loading, refreshing } = useAiCreditsUsage(scope, {
    enabled: eligible,
    personalWallet: personal,
  });

  const chargedTurn = useRef(turnActive && aiCreditsRouted);
  const wasActive = useRef(turnActive);
  const chatKey = `${projectId ?? ''}|${worktreeId ?? ''}|${chatId ?? ''}`;
  const previousReadScope = useRef(chatKey);
  useEffect(() => {
    const changed = previousReadScope.current !== chatKey;
    previousReadScope.current = chatKey;
    if (changed && eligible && refreshing) invalidateAiCreditsUsageCache();
  }, [chatKey, eligible, refreshing]);
  const lastChatKey = useRef(chatKey);
  useEffect(() => {
    if (lastChatKey.current !== chatKey) {
      lastChatKey.current = chatKey;
      chargedTurn.current = false;
      wasActive.current = turnActive;
      return;
    }
    if (turnActive) {
      if (!wasActive.current) chargedTurn.current = aiCreditsRouted;
      else if (aiCreditsRouted) chargedTurn.current = true;
    } else if (wasActive.current && chargedTurn.current) {
      chargedTurn.current = false;
      refreshAiCreditsAfterChargedTurn();
    }
    wasActive.current = turnActive;
  }, [turnActive, aiCreditsRouted, chatKey]);

  const credits = eligible ? personalWalletCredits(state) : null;

  const displayScope = eligible ? chatKey : null;
  const [displayedScope, setDisplayedScope] = useState<string | null>(null);
  useEffect(() => {
    setDisplayedScope((previous) => {
      if (credits !== null && displayScope !== null) return displayScope;
      return previous === displayScope ? previous : null;
    });
  }, [credits, displayScope]);
  useEffect(() => {
    const onAccountChanged = (event: Event): void => {
      if (mayChangeCanopyCloudIdentity(event)) setDisplayedScope(null);
    };
    window.addEventListener(
      CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT,
      onAccountChanged,
    );
    return (): void => {
      window.removeEventListener(
        CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT,
        onAccountChanged,
      );
    };
  }, []);

  const pending =
    credits === null &&
    displayScope !== null &&
    displayedScope === displayScope &&
    loading;
  return { credits, pending };
}
