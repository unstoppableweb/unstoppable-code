import { useEffect, useMemo, useRef } from 'react';
import type {
  AppWindowApi,
  AppWindowConfirmCloseResponder,
} from '@canopy/desktop-shared/types';
import {
  commitFocusedWorkflowField,
  hasPendingWorkflowFieldEdits,
  useUnsavedChangesGuard,
  type UnsavedChangesSaveResult,
  type WorkflowEditUnsavedPrompt,
} from '@canopy/ui-app/workflows';
import {
  registerNavigationGuard,
  runWithoutNavigationGuard,
} from '@/stores/navigationStore';

export interface WorkflowEditGuardOptions {
  readonly isDirty: boolean;
  readonly save: () => Promise<UnsavedChangesSaveResult>;
  readonly discard?: () => void;
  readonly targetKey: string;
}

export interface WorkflowEditGuard {
  readonly confirmLeave: () => Promise<boolean>;
  readonly canLeaveNow: () => boolean;
  readonly prompt: WorkflowEditUnsavedPrompt | null;
  readonly error: string | null;
  readonly clearError: () => void;
  readonly runWithoutNavigationGuard: <T>(fn: () => T) => T;
}

function getAppWindowApi(): AppWindowApi | undefined {
  return typeof window !== 'undefined' ? window.api?.appWindow : undefined;
}

function reportUnsavedChanges(dirty: boolean): Promise<void> {
  const api = getAppWindowApi();
  if (!api) return Promise.resolve();
  return api.setUnsavedChanges(dirty).catch(() => undefined);
}

export function useWorkflowEditGuard({
  isDirty,
  save,
  discard,
  targetKey,
}: WorkflowEditGuardOptions): WorkflowEditGuard {
  const guard = useUnsavedChangesGuard({ isDirty, save, discard, targetKey });
  const { canLeaveNow, confirmLeave, prompting } = guard;

  useEffect(
    () =>
      registerNavigationGuard(() => {
        if (!hasPendingWorkflowFieldEdits()) {
          return canLeaveNow() ? true : confirmLeave();
        }
        return (async (): Promise<boolean> => {
          await commitFocusedWorkflowField();
          return canLeaveNow() ? true : confirmLeave();
        })();
      }),
    [canLeaveNow, confirmLeave],
  );

  useEffect(() => {
    void reportUnsavedChanges(isDirty);
  }, [isDirty]);
  useEffect(
    () => (): void => {
      void reportUnsavedChanges(false);
    },
    [],
  );

  const pendingAckRef = useRef<AppWindowConfirmCloseResponder | null>(null);
  const promptingRef = useRef(prompting);
  promptingRef.current = prompting;
  useEffect(() => {
    if (!prompting) return;
    const responder = pendingAckRef.current;
    pendingAckRef.current = null;
    responder?.acknowledgeShown();
  }, [prompting]);

  useEffect(() => {
    const api = getAppWindowApi();
    if (!api) return undefined;
    let active = true;
    const handleConfirmClose = async (
      responder: AppWindowConfirmCloseResponder,
    ): Promise<void> => {
      const flushedPending = hasPendingWorkflowFieldEdits();
      if (flushedPending) {
        await commitFocusedWorkflowField();
        if (!active) {
          responder.acknowledgeShown();
          responder.resolve(true);
          return;
        }
      }
      if (canLeaveNow()) {
        if (flushedPending) await reportUnsavedChanges(false);
        responder.acknowledgeShown();
        responder.resolve(true);
        return;
      }
      const alreadyShown = promptingRef.current;
      if (!alreadyShown) pendingAckRef.current = responder;
      const decision = confirmLeave();
      if (alreadyShown) responder.acknowledgeShown();
      const proceed = await decision;
      if (pendingAckRef.current === responder) {
        pendingAckRef.current = null;
        responder.acknowledgeShown();
      }
      if (proceed) await reportUnsavedChanges(false);
      responder.resolve(proceed);
    };
    const unsubscribe = api.onConfirmClose((_request, responder) => {
      void handleConfirmClose(responder);
    });
    return (): void => {
      active = false;
      unsubscribe();
    };
  }, [canLeaveNow, confirmLeave]);

  const prompt = useMemo<WorkflowEditUnsavedPrompt | null>(
    () =>
      guard.prompting
        ? {
            saving: guard.saving,
            onSave: guard.onSave,
            onDiscard: guard.onDiscard,
            onKeepEditing: guard.onKeepEditing,
          }
        : null,
    [
      guard.prompting,
      guard.saving,
      guard.onSave,
      guard.onDiscard,
      guard.onKeepEditing,
    ],
  );

  return {
    confirmLeave,
    canLeaveNow,
    prompt,
    error: guard.error,
    clearError: guard.clearError,
    runWithoutNavigationGuard,
  };
}
