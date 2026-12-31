'use client';

import { useCallback, useEffect, useRef, useState, type JSX } from 'react';
import { ConfirmDialog } from '@canopy/ui-shared/components';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';

export type UnsavedChangesSaveResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly message?: string };

export interface UseUnsavedChangesGuardOptions {
  readonly isDirty: boolean;
  readonly save: () => Promise<UnsavedChangesSaveResult>;
  readonly discard?: () => void;
  readonly targetKey: string;
}

export interface UnsavedChangesGuard {
  readonly confirmLeave: () => Promise<boolean>;
  readonly canLeaveNow: () => boolean;
  readonly prompting: boolean;
  readonly saving: boolean;
  readonly error: string | null;
  readonly clearError: () => void;
  readonly onSave: () => void;
  readonly onDiscard: () => void;
  readonly onKeepEditing: () => void;
}

export function useUnsavedChangesGuard({
  isDirty,
  save,
  discard,
  targetKey,
}: UseUnsavedChangesGuardOptions): UnsavedChangesGuard {
  const [prompting, setPrompting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const resolverRef = useRef<((leave: boolean) => void) | null>(null);
  const dirtyRef = useRef(isDirty);
  const saveRef = useRef(save);
  const discardRef = useRef(discard);
  dirtyRef.current = isDirty;
  saveRef.current = save;
  discardRef.current = discard;

  const savingRef = useRef(false);
  const targetKeyRef = useRef(targetKey);
  targetKeyRef.current = targetKey;

  const settle = useCallback((leave: boolean): void => {
    const resolve = resolverRef.current;
    resolverRef.current = null;
    setPrompting(false);
    setSaving(false);
    resolve?.(leave);
  }, []);

  const canLeaveNow = useCallback((): boolean => !dirtyRef.current, []);

  const confirmLeave = useCallback((): Promise<boolean> => {
    if (!dirtyRef.current) return Promise.resolve(true);
    resolverRef.current?.(false);
    setError(null);
    setSaving(savingRef.current);
    setPrompting(true);
    return new Promise<boolean>((resolve) => {
      resolverRef.current = resolve;
    });
  }, []);

  const onSave = useCallback((): void => {
    if (resolverRef.current === null || savingRef.current) return;
    const savedTarget = targetKeyRef.current;
    savingRef.current = true;
    setSaving(true);
    setError(null);
    void Promise.resolve()
      .then(() => saveRef.current())
      .finally(() => {
        savingRef.current = false;
      })
      .then(
        (result): UnsavedChangesSaveResult => result,
        (reason: unknown): UnsavedChangesSaveResult => ({
          ok: false,
          message: reason instanceof Error ? reason.message : undefined,
        }),
      )
      .then((result) => {
        if (targetKeyRef.current !== savedTarget) {
          setSaving(false);
          return;
        }
        if (resolverRef.current === null) return;
        if (result.ok) {
          settle(true);
          return;
        }
        setError(result.message ?? null);
        settle(false);
      });
  }, [settle]);

  const onDiscard = useCallback((): void => {
    if (resolverRef.current === null) return;
    discardRef.current?.();
    settle(true);
  }, [settle]);

  const onKeepEditing = useCallback((): void => {
    settle(false);
  }, [settle]);
  const clearError = useCallback((): void => setError(null), []);

  useEffect(() => {
    return (): void => {
      resolverRef.current?.(false);
      resolverRef.current = null;
      setPrompting(false);
      setSaving(false);
      setError(null);
    };
  }, [targetKey]);

  return {
    confirmLeave,
    canLeaveNow,
    prompting,
    saving,
    error,
    clearError,
    onSave,
    onDiscard,
    onKeepEditing,
  };
}

export interface UnsavedChangesDialogProps {
  readonly name: string;
  readonly saving?: boolean;
  readonly onSave: () => void;
  readonly onDiscard: () => void;
  readonly onKeepEditing: () => void;
}

export function UnsavedChangesDialog({
  name,
  saving = false,
  onSave,
  onDiscard,
  onKeepEditing,
}: UnsavedChangesDialogProps): JSX.Element {
  return (
    <ConfirmDialog
      title={
        <span>
          Save changes to “<span className={REPLAY_MASK_CLASS}>{name}</span>”?
        </span>
      }
      message="Discarding loses the edits you haven’t saved."
      confirmLabel="Save changes"
      busyLabel="Saving…"
      busy={saving}
      onConfirm={onSave}
      onCancel={onKeepEditing}
      secondaryAction={{
        label: 'Discard',
        onSelect: onDiscard,
        testId: 'workflows-unsaved-discard',
      }}
      dataTestId="workflows-unsaved-dialog"
      confirmTestId="workflows-unsaved-save"
      cancelTestId="workflows-unsaved-cancel"
    />
  );
}
