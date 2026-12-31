import {
  AgentSentTitle,
  useAgentSentReceivingContext,
} from '@canopy/ui-shared';
import { useCallback, useEffect, useRef, useState, type JSX } from 'react';
import type {
  AttachmentMeta,
  ChatAttachmentPromptContext,
  FileReference,
} from '@canopy/desktop-shared/types';
import {
  useChatStore as useLiveChatStore,
  type QueuedChatMessage,
} from '@/stores/chatStore';
import {
  findQueuedEditScope,
  queuedEditStart,
} from '@/stores/chat/slices/queue';
import { localSendOwner, ownsLocalSend } from '@/stores/chat/local-send-owner';
import { useChatSurfaceStore } from '@/stores/chat/surface-store';
import { ChatInput, type ChatInputEditingState } from './ChatInput';
import type { ActiveComposerView } from './types';

interface QueuedMessageEditorProps {
  message: QueuedChatMessage;
  index: number;
  composerTab: ActiveComposerView | null;
  onCancel: () => void;
  onSave: (
    index: number,
    text: string,
    fileReferences: FileReference[],
    attachmentPaths: string[],
    attachmentPromptContexts: ChatAttachmentPromptContext[] | undefined,
    inputMode: 'typed' | 'voice',
    scheduledSendDraft: { runAt: string } | undefined,
    expected?: QueuedChatMessage,
    localAccountEpoch?: number,
  ) => void;
  scheduleEnabled?: boolean;
  pickersEnabled?: boolean;
  autoFocus?: boolean;
}

export function QueuedMessageEditor({
  message,
  index,
  composerTab,
  onCancel,
  onSave,
  scheduleEnabled = false,
  pickersEnabled = true,
  autoFocus,
}: QueuedMessageEditorProps): JSX.Element {
  const receivingContext = useAgentSentReceivingContext();
  const useChatStore = useChatSurfaceStore(useLiveChatStore);
  const [openedIn] = useState(() =>
    findQueuedEditScope(useChatStore.getState(), message),
  );
  const [editorOwner] = useState(() =>
    openedIn ? openedIn.localAccountEpoch : localSendOwner(''),
  );
  const closedByUser = useRef(false);
  const [start] = useState(() =>
    queuedEditStart(useChatStore.getState(), openedIn, message),
  );
  const resumed = start.resumed;
  useEffect(() => {
    if (resumed) useChatStore.getState().dismissUnsavedQueuedEdit(resumed);
  }, [resumed, useChatStore]);
  const agentSent = message.agentSent ?? message.dispatchOptions?.agentSent;
  const [attachments, setAttachments] = useState<AttachmentMeta[]>(
    start.attachments,
  );
  const attachmentsNow = useRef(attachments);
  useEffect(() => {
    attachmentsNow.current = attachments;
  }, [attachments]);

  const handleAddAttachments = useCallback(
    (additions: AttachmentMeta[]): void => {
      if (additions.length === 0) return;
      setAttachments((current) => {
        const seen = new Set(current.map((a) => a.absolutePath));
        const next = [...current];
        for (const attachment of additions) {
          if (!seen.has(attachment.absolutePath)) {
            next.push(attachment);
            seen.add(attachment.absolutePath);
          }
        }
        return next;
      });
    },
    [],
  );

  const handleRemoveAttachment = useCallback((absolutePath: string): void => {
    setAttachments((current) =>
      current.filter((attachment) => attachment.absolutePath !== absolutePath),
    );
  }, []);

  const handleSave = useCallback(
    (
      text: string,
      fileReferences: FileReference[],
      attachmentPaths: string[],
      attachmentPromptContexts: ChatAttachmentPromptContext[] | undefined,
      inputMode: 'typed' | 'voice',
      scheduledSendDraft: { runAt: string } | undefined,
      localAccountEpoch?: number,
    ): void => {
      if (!ownsLocalSend(editorOwner) || !ownsLocalSend(localAccountEpoch))
        return;
      closedByUser.current = true;
      onSave(
        index,
        text,
        fileReferences,
        attachmentPaths,
        attachmentPromptContexts,
        inputMode,
        scheduledSendDraft,
        message,
        editorOwner ?? localAccountEpoch,
      );
    },
    [index, onSave, message, editorOwner],
  );

  const handleCancel = useCallback((): void => {
    closedByUser.current = true;
    onCancel();
  }, [onCancel]);

  const handleUnmount = useCallback(
    (text: string, fileReferences: FileReference[]): void => {
      if (closedByUser.current || openedIn === undefined) return;
      useChatStore
        .getState()
        .keepQueuedEditIfRowLeft(
          openedIn,
          message,
          text,
          fileReferences,
          attachmentsNow.current,
        );
    },
    [message, openedIn, useChatStore],
  );

  const editingState: ChatInputEditingState = {
    autoFocus,
    initialText: start.text,
    initialFileReferences: start.fileReferences,
    attachments,
    onAddAttachments: handleAddAttachments,
    onRemoveAttachment: handleRemoveAttachment,
    onCancel: handleCancel,
    onSave: handleSave,
    onUnmount: handleUnmount,
    scheduledSendDraft: message.scheduledSendDraft,
    scheduleEnabled,
    pickersEnabled,
  };

  return (
    <>
      {agentSent && (
        <AgentSentTitle
          agentSent={agentSent}
          receivingContext={receivingContext}
        />
      )}
      <ChatInput tab={composerTab} editingState={editingState} />
    </>
  );
}
