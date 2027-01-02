import { useMemo } from 'react';
import type { AiCreditsScopeRequest } from '@canopy/desktop-shared/types';
import {
  APP_ADVISOR_PROJECT_ID,
  PERSONAL_WORKSPACE_CONTEXT,
} from '@canopy/desktop-shared/types';
import { serializeWorkspaceContext } from '@canopy/protocol/workspace-context';
import { useWorkspaceContextStore } from '@/stores/workspaceContextStore';
import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';
import { isWebCoreScope } from '@/lib/chat-authority';

export function useNavigationScopeKey(): string {
  return useWorkspaceContextStore((store) =>
    serializeWorkspaceContext(store.state.context),
  );
}

export function readNavigationScopeKey(): string {
  try {
    return serializeWorkspaceContext(
      useWorkspaceContextStore.getState().state.context,
    );
  } catch {
    return serializeWorkspaceContext(PERSONAL_WORKSPACE_CONTEXT);
  }
}

export function aiCreditsScopeKey(
  scope: AiCreditsScopeRequest | undefined,
  navigationKey: string,
): string {
  if (!scope || scope.kind === 'navigation') {
    return `nav|${navigationKey}`;
  }
  return [
    'work',
    scope.projectId,
    scope.worktreeId ?? '',
    scope.chatId ?? '',
    navigationKey,
  ].join('|');
}

export function chatAiCreditsScope(
  projectId: string | null | undefined,
  worktreeId?: string | null,
  chatId?: string | null,
): AiCreditsScopeRequest | undefined {
  if (!projectId) return undefined;
  if (isWebCoreScope(projectId) || isPairedComputerId(projectId))
    return undefined;
  return {
    kind: 'work',
    projectId,
    ...(worktreeId ? { worktreeId } : {}),
    ...(chatId ? { chatId } : {}),
  };
}

export const APP_ADVISOR_AI_CREDITS_SCOPE: AiCreditsScopeRequest = {
  kind: 'work',
  projectId: APP_ADVISOR_PROJECT_ID,
};

export function useStableAiCreditsScope(
  scope: AiCreditsScopeRequest | undefined,
): { scope: AiCreditsScopeRequest | undefined; key: string } {
  const navigationKey = useNavigationScopeKey();
  const key = aiCreditsScopeKey(scope, navigationKey);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed by value
  const stableScope = useMemo(() => scope, [key]);
  return { scope: stableScope, key };
}

export function aiCreditsWalletKey(
  target:
    | { readonly projectId: string; readonly worktreeId?: string }
    | null
    | undefined,
  navigationKey: string,
): string | null {
  const scope = chatAiCreditsScope(target?.projectId, target?.worktreeId);
  return scope ? aiCreditsScopeKey(scope, navigationKey) : null;
}

export function useAiCreditsWalletKey(
  target:
    | { readonly projectId: string; readonly worktreeId?: string }
    | null
    | undefined,
): string | null {
  return aiCreditsWalletKey(target, useNavigationScopeKey());
}

export function useChatTargetAiCreditsScope(
  target:
    | {
        readonly projectId: string;
        readonly worktreeId?: string;
        readonly chatId?: string;
      }
    | null
    | undefined,
): AiCreditsScopeRequest | undefined {
  const projectId = target?.projectId;
  const worktreeId = target?.worktreeId;
  const chatId = target?.chatId;
  return useMemo(
    () => chatAiCreditsScope(projectId, worktreeId, chatId),
    [projectId, worktreeId, chatId],
  );
}
