import { useId, useState, type JSX } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { FieldError, UnsavedMessageEdits } from '@canopy/ui-shared/components';
import { useChatStore as useLiveChatStore } from '@/stores/chatStore';
import type { UnsavedQueuedEdit } from '@/stores/chat/state';
import { unsavedQueuedEditShown } from '@/stores/chat/slices/queue';
import { useChatSurfaceStore } from '@/stores/chat/surface-store';
import { ownsLocalSend } from '@/stores/chat/local-send-owner';
import { rememberReturnedInputs } from '@/stores/chat/local-refusal';
import { restoreQueuedEdit } from '@/lib/chatDraftInbox';
import type { DraftRefusal } from '@/lib/chatDraftStorage';
import { requestChatComposerText } from '@canopy/app-core';

const RESTORE_REFUSED: Record<DraftRefusal, string> = {
  changed:
    "Couldn't restore this edit. This chat's draft just changed. Try again, or copy the edit.",
  unsaved:
    "Couldn't restore this edit. It can't be saved on this computer now. Copy it to keep it.",
};

interface UnsavedQueuedEditsProps {
  readonly worktreeTarget: { projectId: string; worktreeId: string } | null;
  readonly chatId: string;
}

export function UnsavedQueuedEdits({
  worktreeTarget,
  chatId,
}: UnsavedQueuedEditsProps): JSX.Element | null {
  const useChatStore = useChatSurfaceStore(useLiveChatStore);
  const worktreeKey =
    worktreeTarget === null
      ? null
      : `${worktreeTarget.projectId}/${worktreeTarget.worktreeId}`;
  const edits = useChatStore(
    useShallow((state) =>
      state.unsavedQueuedEdits.filter(
        (edit) =>
          edit.worktreeKey === worktreeKey &&
          edit.chatId === chatId &&
          unsavedQueuedEditShown(state, edit),
      ),
    ),
  );
  const dismiss = useChatStore((state) => state.dismissUnsavedQueuedEdit);
  const refusalId = useId();
  const [refused, setRefused] = useState<{
    readonly edit: UnsavedQueuedEdit;
    readonly refusal: DraftRefusal;
  } | null>(null);
  if (edits.length === 0) return null;
  const editOf = (draft: { id: string }): UnsavedQueuedEdit | undefined =>
    edits.find((candidate) => candidate.id === draft.id);
  return (
    <>
      <UnsavedMessageEdits
        drafts={edits}
        onDismiss={(draft): void => {
          const edit = editOf(draft);
          if (edit) dismiss(edit);
        }}
        onRestore={(draft): void => {
          const edit = editOf(draft);
          if (
            !edit ||
            !ownsLocalSend(edit.localAccountEpoch ?? edit.editedAsEpoch) ||
            !worktreeTarget ||
            !useChatStore
              .getState()
              .worktreeChats[edit.worktreeKey]?.tabs.some(
                (tab) => tab.id === chatId,
              )
          )
            return;
          if (edit.localAccountEpoch === undefined) {
            const files = (edit.attachments ?? []).filter(
              ({ absolutePath }) => absolutePath !== '',
            );
            if (
              edit.text === ''
                ? files.length === 0
                : !requestChatComposerText({ chatId, text: edit.text })
            )
              return;
            if (files.length > 0)
              useChatStore.getState().addPendingAttachments(files, {
                ...worktreeTarget,
                chatId,
              });
            dismiss(edit);
            return;
          }
          const refusal =
            edit.text.trim() || edit.fileReferences?.length
              ? restoreQueuedEdit(
                  chatId,
                  edit.text,
                  edit.localAccountEpoch,
                  edit.fileReferences,
                )
              : undefined;
          setRefused(refusal ? { edit, refusal } : null);
          if (refusal) return;
          if (!ownsLocalSend(edit.localAccountEpoch)) return;
          if (edit.attachments?.length) {
            rememberReturnedInputs(edit.localAccountEpoch, edit.attachments);
            useChatStore.getState().addPendingAttachments(edit.attachments, {
              ...worktreeTarget,
              chatId,
            });
          }
          dismiss(edit);
        }}
      />
      {refused && edits.includes(refused.edit) && (
        <FieldError id={refusalId} announce>
          {RESTORE_REFUSED[refused.refusal]}
        </FieldError>
      )}
    </>
  );
}
