import { useState, type JSX } from 'react';
import { ConfirmDialog } from '@canopy/ui-shared/components';
import { isWebCoreScope } from '@/lib/chat-authority';
import { useChatStore } from '@/stores/chatStore';
import {
  useFileTabUiStore,
  type PendingUnsavedFileClose,
} from '@/stores/fileTabUiStore';
import {
  desktopFileSessionController,
  useDesktopFileTabSession,
} from '@/lib/file-viewer/desktop-file-session-controller';

export function FileTabCloseGuard(): JSX.Element | null {
  const pending = useFileTabUiStore((s) => s.pendingUnsavedClose);

  if (!pending) return null;

  return <FileTabCloseGuardModal pending={pending} />;
}

interface FileTabCloseGuardModalProps {
  pending: PendingUnsavedFileClose;
}

function FileTabCloseGuardModal({
  pending,
}: FileTabCloseGuardModalProps): JSX.Element {
  const [isSaving, setIsSaving] = useState(false);
  const session = useDesktopFileTabSession(pending.tabId, pending.fileKey);
  const error = session?.status === 'error' ? (session.error ?? null) : null;
  const [saveFailure, setSaveFailure] = useState<string | null>(null);
  const savesThroughMain = !isWebCoreScope(pending.worktreeId);

  function handleDismiss(): void {
    if (isSaving) return;
    useFileTabUiStore.getState().clearPendingUnsavedClose();
  }

  function handleDontSave(): void {
    if (isSaving) return;
    if (!desktopFileSessionController.matches(pending.tabId, pending.fileKey)) {
      useFileTabUiStore.getState().clearPendingUnsavedClose();
      return;
    }
    desktopFileSessionController.discardTab(pending.tabId);
    useChatStore.getState().closeTab(pending.tabId, {
      force: true,
      projectId: pending.projectId,
      worktreeId: pending.worktreeId,
    });
    useFileTabUiStore.getState().clearPendingUnsavedClose();
  }

  async function handleSave(): Promise<void> {
    if (!desktopFileSessionController.matches(pending.tabId, pending.fileKey)) {
      useFileTabUiStore.getState().clearPendingUnsavedClose();
      return;
    }
    const inheritedError = error !== saveFailure ? error : null;
    setSaveFailure(null);
    setIsSaving(true);
    try {
      const saved = await desktopFileSessionController.saveTab(pending.tabId);
      if (!saved) {
        const after = desktopFileSessionController.matches(
          pending.tabId,
          pending.fileKey,
        )
          ? desktopFileSessionController.getSession(pending.tabId)
          : undefined;
        if (
          after?.status === 'error' &&
          after.error !== null &&
          after.error !== inheritedError
        ) {
          setSaveFailure(after.error);
        }
        if (
          desktopFileSessionController.matches(
            pending.tabId,
            pending.fileKey,
          ) &&
          useFileTabUiStore.getState().pendingUnsavedClose === pending &&
          desktopFileSessionController.getSession(pending.tabId)?.saveConflict
        ) {
          useFileTabUiStore.getState().clearPendingUnsavedClose();
          void desktopFileSessionController.saveTab(pending.tabId);
        }
        return;
      }
      if (desktopFileSessionController.isDirty(pending.tabId)) return;
      if (
        !desktopFileSessionController.matches(pending.tabId, pending.fileKey)
      ) {
        return;
      }
      const current = useFileTabUiStore.getState().pendingUnsavedClose;
      if (
        !current ||
        current.tabId !== pending.tabId ||
        current.fileKey !== pending.fileKey ||
        current.projectId !== pending.projectId ||
        current.worktreeId !== pending.worktreeId ||
        current.title !== pending.title ||
        current.filePath !== pending.filePath
      ) {
        return;
      }
      useChatStore.getState().closeTab(pending.tabId, {
        force: true,
        projectId: pending.projectId,
        worktreeId: pending.worktreeId,
      });
      useFileTabUiStore.getState().clearPendingUnsavedClose();
    } finally {
      setIsSaving(false);
    }
  }

  return (
    <ConfirmDialog
      title={`Save changes to “${pending.title}”?`}
      message="Discarding loses the edits you haven’t saved."
      confirmLabel="Save changes"
      busyLabel="Saving…"
      busy={isSaving}
      errorMessage={error}
      {...(error !== null && error === saveFailure && !savesThroughMain
        ? { errorSource: 'file-tab-close-save' }
        : { errorRecordingDisabled: true as const })}
      onConfirm={() => {
        void handleSave();
      }}
      onCancel={handleDismiss}
      secondaryAction={{
        label: 'Discard',
        onSelect: handleDontSave,
        testId: 'file-tab-close-guard-discard',
      }}
      dataTestId="file-tab-close-guard"
      confirmTestId="file-tab-close-guard-save"
      cancelTestId="file-tab-close-guard-cancel"
    />
  );
}
