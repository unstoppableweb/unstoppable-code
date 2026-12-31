import {
  memo,
  useCallback,
  useEffect,
  useRef,
  useState,
  type JSX,
} from 'react';
import type { CodexAccountModelAccessFailure } from '@canopy/protocol/auth-recovery';
import {
  ChatAppNote,
  CodexAccountModelNotice,
} from '@canopy/ui-shared/components';
import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';
import {
  useChatStore,
  useChatTabRenderState,
  type ChatMessage,
} from '@/stores/chatStore';
import { retryWithFallbackModel } from './retryWithFallbackModel';
import { useChatHere } from './resolve-chat-target';

function isLatestModelAccessFailure(
  messages: readonly ChatMessage[],
  sourceText: string,
): boolean {
  const lastMessage = messages[messages.length - 1];
  if (!lastMessage) return false;
  return lastMessage.blocks.some(
    (block) =>
      block.type === 'text' &&
      block.modelAccessFailure !== undefined &&
      block.text === sourceText,
  );
}

export interface CodexAccountModelNoticeActionProps {
  failure: CodexAccountModelAccessFailure;
  originChatTabId?: string;
  sourceText: string;
}

export const CodexAccountModelNoticeAction = memo(
  function CodexAccountModelNoticeAction({
    failure,
    originChatTabId,
    sourceText,
  }: CodexAccountModelNoticeActionProps): JSX.Element {
    const { target, press } = useChatHere(originChatTabId);
    const isStreaming = useChatTabRenderState(
      target,
      ({ tab }) => target !== null && tab?.status === 'streaming',
    );
    const isLatest = useChatTabRenderState(
      target,
      ({ tab }) =>
        target !== null &&
        isLatestModelAccessFailure(tab?.messages ?? [], sourceText),
    );
    const [busy, setBusy] = useState(false);
    const mountedRef = useRef(true);
    useEffect(() => {
      mountedRef.current = true;
      return (): void => {
        mountedRef.current = false;
      };
    }, []);

    const fallbackModel = failure.fallbackModel;
    const handleUseFallback = useCallback((): void => {
      if (fallbackModel === undefined) return;
      const resolved = press();
      if (!resolved) return;
      const liveTab = useChatStore
        .getState()
        .worktreeChats[
          `${resolved.target.projectId}/${resolved.target.worktreeId}`
        ]?.tabs.find((tab) => tab.id === resolved.target.chatId);
      if (liveTab?.status === 'streaming') return;
      if (!isLatestModelAccessFailure(liveTab?.messages ?? [], sourceText)) {
        return;
      }
      setBusy(true);
      void (async (): Promise<void> => {
        try {
          await retryWithFallbackModel(
            fallbackModel,
            resolved.target,
            resolved.messages,
          );
        } catch {
        } finally {
          if (mountedRef.current) setBusy(false);
        }
      })();
    }, [fallbackModel, press, sourceText]);

    return (
      <>
        <CodexAccountModelNotice
          failure={failure}
          {...(target !== null ? { onUseFallback: handleUseFallback } : {})}
          busy={busy}
          disabled={!isLatest || isStreaming}
        />
        {target !== null &&
          isPairedComputerId(target.projectId) &&
          isLatest && (
            <ChatAppNote text="After switching, send your message again on the paired computer." />
          )}
      </>
    );
  },
);
