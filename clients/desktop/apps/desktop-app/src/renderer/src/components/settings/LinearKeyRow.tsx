import type { SecureStorageFailure } from '@canopy/execution-engine/types/secure-storage';
import { SecureStorageNotice } from '@/components/auth/SecureStorageNotice';
import { unknownSecureStorageFailure } from '@/lib/secureStorageNotice';
import {
  Button,
  ConfirmDialog,
  Notice,
  type ProviderStatusDotTone,
  StatusLabel,
  TextLink,
} from '@canopy/ui-shared/components';
import { LINEAR_ISSUE_TRACKER } from '@canopy/protocol/issue-trackers';
import { IssueTrackerKeyRowView } from '@canopy/ui-app/issue-trackers';
import {
  type JSX,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from 'react';
import {
  readLinearCredentialPresence,
  useSavedLinearStatus,
} from '@/hooks/useLinearStatus';
import { notifyLinearConnectionChanged } from '@/lib/integrationConnectionEvents';
import { POSTHOG_REPLAY_BLOCK_CLASS } from '@canopy/desktop-instrumentation/posthog-replay-privacy';

const TOKEN_SAVE_DEBOUNCE_MS = 600;

let linearTokenWriteQueue: Promise<void> = Promise.resolve();

export function LinearKeyRow(): JSX.Element {
  const [draft, setDraft] = useState('');
  const [stored, setStored] = useState(false);
  const [linearLoaded, setLinearLoaded] = useState(false);
  const [draftVisible, setDraftVisible] = useState(false);
  const [linearStorageFailure, setLinearStorageFailure] =
    useState<SecureStorageFailure | null>(null);
  const [linearError, setLinearError] = useState<string | null>(null);
  const [linearSaving, setLinearSaving] = useState(false);
  const [removeOpen, setRemoveOpen] = useState(false);
  const [entering, setEntering] = useState(false);
  const enteringRef = useRef(false);
  const focusedRef = useRef(false);
  const lastSavedRef = useRef('');
  const linearInputRef = useRef<HTMLInputElement>(null);
  const eyeButtonRef = useRef<HTMLButtonElement>(null);
  const linearReadFailedRef = useRef(false);
  const linearSaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const latestDraftRef = useRef(draft);
  const lastWriteRef = useRef('');
  const lastWriteRevisionRef = useRef(0);
  const linearEditRevisionRef = useRef(0);
  const linearReadRequestRef = useRef(0);
  const linearSaveRequestRef = useRef(0);
  const removeButtonRef = useRef<HTMLButtonElement>(null);

  const { status: linearStatus, recheck } = useSavedLinearStatus(stored);
  const linearInputId = useId();

  const loadLinearCredential = useCallback(async (): Promise<void> => {
    const editRevision = linearEditRevisionRef.current;
    const request = ++linearReadRequestRef.current;
    try {
      const presence = await linearTokenWriteQueue.then(
        readLinearCredentialPresence,
      );
      if (
        request !== linearReadRequestRef.current ||
        editRevision !== linearEditRevisionRef.current
      )
        return;
      if (!presence.success) {
        linearReadFailedRef.current = true;
        setLinearStorageFailure(
          presence.secureStorageFailure ?? unknownSecureStorageFailure('read'),
        );
        setLinearError(presence.error);
        return;
      }
      const recoveredFailedRead = linearReadFailedRef.current;
      linearReadFailedRef.current = false;
      setLinearStorageFailure(null);
      setLinearError(null);
      setStored(presence.stored);
      if (recoveredFailedRead) notifyLinearConnectionChanged(presence.stored);
    } catch {
      if (
        request !== linearReadRequestRef.current ||
        editRevision !== linearEditRevisionRef.current
      )
        return;
      setLinearStorageFailure(unknownSecureStorageFailure('read'));
      setLinearError('Couldn’t read your saved Linear key. Try again.');
      linearReadFailedRef.current = true;
    } finally {
      setLinearLoaded(true);
    }
  }, []);

  useEffect(() => {
    void loadLinearCredential();
  }, [loadLinearCredential]);

  const settleEntry = useCallback((): void => {
    if (
      !enteringRef.current ||
      linearSaveTimer.current !== null ||
      lastSavedRef.current !== latestDraftRef.current
    )
      return;
    enteringRef.current = false;
    setEntering(false);
    latestDraftRef.current = '';
    setDraft('');
    setDraftVisible(false);
  }, []);

  const commitLinearCredential = useCallback(
    async (token: string): Promise<boolean> => {
      const editRevision = linearEditRevisionRef.current;
      const request = ++linearSaveRequestRef.current;
      const isLatestWrite = (): boolean =>
        request === linearSaveRequestRef.current;
      const isCurrent = (): boolean =>
        isLatestWrite() &&
        editRevision === linearEditRevisionRef.current &&
        latestDraftRef.current === token;
      lastWriteRef.current = token;
      lastWriteRevisionRef.current = editRevision;
      setLinearSaving(true);
      linearReadFailedRef.current = false;
      try {
        const save = linearTokenWriteQueue.then(() =>
          window.api.saveLinearToken(token),
        );
        linearTokenWriteQueue = save.then(
          () => undefined,
          () => undefined,
        );
        const result = await save;
        if (result.success) {
          lastSavedRef.current = token;
          if (isLatestWrite()) setStored(token.trim().length > 0);
          notifyLinearConnectionChanged(token.trim().length > 0);
        }
        if (!isLatestWrite()) return result.success;
        if (!result.success) {
          setLinearStorageFailure(
            result.secureStorageFailure ?? unknownSecureStorageFailure('write'),
          );
          setLinearError(result.error);
          return false;
        }
        setLinearStorageFailure(null);
        setLinearError(null);
        if (enteringRef.current) {
          if (!focusedRef.current) settleEntry();
        } else if (isCurrent()) {
          latestDraftRef.current = '';
          setDraft('');
          setDraftVisible(false);
        }
        return true;
      } catch {
        if (isLatestWrite()) {
          setLinearStorageFailure(unknownSecureStorageFailure('write'));
          setLinearError('Couldn’t save your Linear key. Try again.');
        }
        return false;
      } finally {
        if (isLatestWrite()) setLinearSaving(false);
      }
    },
    [settleEntry],
  );

  const cancelScheduledSave = useCallback((): void => {
    if (linearSaveTimer.current) clearTimeout(linearSaveTimer.current);
    linearSaveTimer.current = null;
  }, []);

  const scheduleLinearSave = useCallback(
    (token: string): void => {
      cancelScheduledSave();
      linearSaveTimer.current = setTimeout(() => {
        linearSaveTimer.current = null;
        void commitLinearCredential(token);
      }, TOKEN_SAVE_DEBOUNCE_MS);
    },
    [cancelScheduledSave, commitLinearCredential],
  );

  useEffect(() => {
    return (): void => {
      if (linearSaveTimer.current) {
        clearTimeout(linearSaveTimer.current);
        linearSaveTimer.current = null;
        void commitLinearCredential(latestDraftRef.current);
      }
    };
  }, [commitLinearCredential]);

  function handleDraftChange(e: React.ChangeEvent<HTMLInputElement>): void {
    const next = e.target.value;
    linearEditRevisionRef.current += 1;
    linearReadFailedRef.current = false;
    latestDraftRef.current = next;
    setDraft(next);
    if (stored && !enteringRef.current) return;
    enteringRef.current = true;
    setEntering(true);
    if (!next.trim() && !stored && !lastWriteRef.current.trim()) {
      cancelScheduledSave();
      setLinearSaving(false);
      return;
    }
    setLinearSaving(true);
    scheduleLinearSave(next);
  }

  function saveReplacement(): void {
    if (!draft.trim() || linearSaving) return;
    void commitLinearCredential(draft);
  }

  function cancelReplacement(): void {
    linearEditRevisionRef.current += 1;
    latestDraftRef.current = '';
    setDraft('');
    setDraftVisible(false);
  }

  function handleEntryFocus(): void {
    focusedRef.current = true;
  }

  function handleEntryBlur(event: React.FocusEvent): void {
    const next = event.relatedTarget;
    if (
      next !== null &&
      (next === linearInputRef.current || next === eyeButtonRef.current)
    )
      return;
    focusedRef.current = false;
    settleEntry();
  }

  const savedState = stored && !entering;
  const replacing = savedState && draft.length > 0;

  let linearHint: ReactNode;
  let linearTone: ProviderStatusDotTone | null;
  if (linearError) {
    linearHint = 'Your key is not available.';
    linearTone = 'failed';
  } else if (!linearLoaded) {
    linearHint = 'Optional.';
    linearTone = null;
  } else if (linearSaving && !removeOpen) {
    linearHint = 'Validating API key…';
    linearTone = 'pending';
  } else if (!stored) {
    linearHint = 'Not connected.';
    linearTone = 'signed-out';
  } else if (linearStatus === null) {
    linearHint = 'Key saved.';
    linearTone = 'pending';
  } else if (linearStatus.authenticated) {
    linearTone = 'connected';
    linearHint = linearStatus.displayName ? (
      <>
        Signed in as{' '}
        <span className={POSTHOG_REPLAY_BLOCK_CLASS}>
          {linearStatus.displayName}
        </span>
      </>
    ) : (
      'API key is valid.'
    );
  } else if (linearStatus.error) {
    linearTone = 'failed';
    linearHint = (
      <>
        <StatusLabel>{linearStatus.error}</StatusLabel>{' '}
        <Button
          variant="link"
          data-testid="settings-linear-check-again"
          onClick={recheck}
        >
          Check again
        </Button>
        . Create a personal API key in{' '}
        <TextLink
          href="https://linear.app/settings/account/security/api-keys"
          size="xs"
          target="_blank"
          rel="noopener noreferrer"
        >
          Linear API settings
        </TextLink>
        .
      </>
    );
  } else {
    linearHint = 'Not connected.';
    linearTone = 'signed-out';
  }

  return (
    <IssueTrackerKeyRowView
      provider={LINEAR_ISSUE_TRACKER}
      inputId={linearInputId}
      tone={linearTone}
      hint={linearHint}
      state={replacing ? 'replacing' : savedState ? 'saved' : 'empty'}
      saving={linearSaving}
      loaded={linearLoaded}
      draft={draft}
      draftVisible={draftVisible}
      placeholder={
        savedState ? 'Saved. Type to replace' : 'lin_api_xxxxxxxxxxxxxxxxxxxx'
      }
      inputRef={linearInputRef}
      eyeButtonRef={eyeButtonRef}
      removeButtonRef={removeButtonRef}
      onDraftChange={handleDraftChange}
      onEntryFocus={handleEntryFocus}
      onEntryBlur={handleEntryBlur}
      onKeyDown={(event): void => {
        if (event.key === 'Enter' && replacing) {
          event.preventDefault();
          saveReplacement();
        } else if (event.key === 'Escape' && replacing) {
          event.preventDefault();
          if (!linearSaving) cancelReplacement();
        }
      }}
      onToggleVisible={() => setDraftVisible((prev) => !prev)}
      onCancel={cancelReplacement}
      onSave={saveReplacement}
      onRemove={() => setRemoveOpen(true)}
    >
      <SecureStorageNotice
        failure={linearStorageFailure}
        retrying={linearSaving}
        onRetry={(): void => {
          if (
            linearReadFailedRef.current ||
            lastWriteRevisionRef.current !== linearEditRevisionRef.current
          )
            void loadLinearCredential();
          else void commitLinearCredential(lastWriteRef.current);
        }}
      />
      {linearError && !linearStorageFailure && (
        <Notice intent="attention">{linearError}</Notice>
      )}
      {removeOpen ? (
        <ConfirmDialog
          destructive
          title="Remove your Linear API key?"
          message="It’s deleted from this computer. Starting work from a Linear issue stops working until you save a key again."
          confirmLabel="Remove API key"
          busyLabel="Removing…"
          busy={linearSaving}
          dataTestId="settings-linear-remove-confirm"
          restoreFocusRef={removeButtonRef}
          onCancel={() => setRemoveOpen(false)}
          onConfirm={() => {
            cancelReplacement();
            void commitLinearCredential('').then(() => setRemoveOpen(false));
          }}
        />
      ) : null}
    </IssueTrackerKeyRowView>
  );
}
