import { useCallback, useMemo } from 'react';
import { discardChatDraft } from '@/lib/chatDrafts';
import { useChatStore, useWorktreeChatRenderState } from '@/stores/chatStore';
import {
  pipelineAssistantChatKey,
  usePipelineAssistantScopeStore,
} from './pipelineAssistantScope';

export interface PipelineAssistantDraft {
  readonly present: boolean;
  readonly discard: () => void;
}

export function usePipelineAssistantDraft(): PipelineAssistantDraft {
  const scopeId = usePipelineAssistantScopeStore((state) => state.scopeId);
  const tabId = useWorktreeChatRenderState(
    scopeId === null ? null : pipelineAssistantChatKey(scopeId),
    (chat) => chat?.activeTabId ?? null,
  );
  const present = useChatStore(
    (state) => tabId !== null && state.composerTextPresent[tabId] === true,
  );
  const discard = useCallback((): void => {
    if (tabId !== null) discardChatDraft(tabId);
  }, [tabId]);
  return useMemo(() => ({ present, discard }), [present, discard]);
}
