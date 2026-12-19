import type { SecureStorageFailure } from '@canopy/execution-engine/types/secure-storage';
import { SecureStorageNotice } from '@/components/auth/SecureStorageNotice';
import { unknownSecureStorageFailure } from '@/lib/secureStorageNotice';
import {
  Button,
  ConfirmDialog,
  Notice,
  ProviderStatusDot,
  type ProviderStatusDotTone,
  SettingsMarkLabel,
  StatusLabel,
  TextLink,
} from '@canopy/ui-shared/components';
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
import {
  EyeIcon,
  EyeOffIcon,
  LinearIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import { POSTHOG_REPLAY_BLOCK_CLASS } from '@canopy/desktop-instrumentation/posthog-replay-privacy';
import { SettingsRow, SettingsTextField } from './SettingsLayout';

const TOKEN_SAVE_DEBOUNCE_MS = 600;

// Shared by every Linear key row: a remounted row's Linear read and saves wait
// behind the unmount flush of the row it replaced, so that write cannot land
// after a newer edit or leave a stale key on screen.
let linearTokenWriteQueue: Promise<void> = Promise.resolve();

/**
 * The Linear API key row: the Linear mark, name and status dot over its
 * state in words, the key field, and the secure-storage notices. Returns a
 * bare `SettingsRow`, so the caller places it in a group (the Linear tab).
 *
 * CAN-10582: the saved key never reaches the renderer. With no key saved, a
 * typed key saves itself and stays in the field until focus leaves the field
 * and its reveal button, so a pause while typing can't split it; once one is
 * saved, the empty field replaces it only on Save (a stray keystroke must not
 * replace a key the user can't see), and Remove asks first.
 */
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
  // Typing a first key: it autosaves and stays visible until the field blurs.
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
  // The edit the last write was made for; Retry repeats it only while the
  // user hasn't edited or canceled since.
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
      if (recoveredFailedRead) notifyLinearConnectionChanged();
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

  // Ends first-key entry once what the field shows is saved: the field
  // empties into the saved state, where only Save replaces the key.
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

  /** Writes `token` (empty removes the key); true once it is written. */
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
          notifyLinearConnectionChanged();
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
        // The same save the timer would have made: it joins the write queue
        // before this returns, and settles the row (which a hidden Settings
        // page keeps) when it answers. A replacement typed over a saved key
        // never schedules one, so it is dropped unsaved.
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
    // No key was saved when typing began: the typed key saves itself, as
    // before, and clearing it removes what it saved.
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

  // The field and its reveal button are one focus group: revealing the typed
  // key keeps it, and leaving both ends entry, so a later clear can't remove
  // the saved key without Remove's confirmation.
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

  // One status line for the Linear row, like the provider rows beside it:
  // the signed-in account, the key's error, or where to get a key.
  // The dot waits for the saved key, so it never flashes Not connected.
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
    // Session replay blocks the account name, not the copy around it.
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
    <SettingsRow
      dataTestId="settings-linear"
      htmlFor={linearInputId}
      label={
        <SettingsMarkLabel
          mark={<LinearIcon size="md" className="shrink-0" aria-hidden />}
          title="Linear"
          status={
            linearTone ? (
              <ProviderStatusDot
                tone={linearTone}
                data-testid="settings-linear-status"
              />
            ) : undefined
          }
          subtitle={linearHint}
        />
      }
      control={
        <>
          <SettingsTextField
            ref={linearInputRef}
            id={linearInputId}
            width="wide"
            aria-label={
              savedState ? 'Replace saved Linear API key' : 'Linear API key'
            }
            type={draftVisible ? 'text' : 'password'}
            autoComplete="off"
            spellCheck={false}
            value={draft}
            onChange={handleDraftChange}
            onFocus={handleEntryFocus}
            onBlur={handleEntryBlur}
            onKeyDown={(event): void => {
              if (event.key === 'Enter' && replacing) {
                event.preventDefault();
                saveReplacement();
              } else if (event.key === 'Escape' && replacing) {
                event.preventDefault();
                // Like the disabled Cancel: a running save still lands.
                if (!linearSaving) cancelReplacement();
              }
            }}
            disabled={!linearLoaded}
            placeholder={
              savedState
                ? 'Saved. Type to replace'
                : 'lin_api_xxxxxxxxxxxxxxxxxxxx'
            }
            data-testid="settings-linear-token-input"
          />
          <Button
            ref={eyeButtonRef}
            size="compact"
            variant="ghost"
            iconOnly
            aria-label={draftVisible ? 'Hide token' : 'Show token'}
            onFocus={handleEntryFocus}
            onBlur={handleEntryBlur}
            onClick={() => setDraftVisible((prev) => !prev)}
          >
            {draftVisible ? (
              <EyeOffIcon size="sm" aria-hidden />
            ) : (
              <EyeIcon size="sm" aria-hidden />
            )}
          </Button>
          {replacing ? (
            <>
              <Button
                size="compact"
                variant="ghost"
                disabled={linearSaving}
                data-testid="settings-linear-token-cancel"
                onClick={cancelReplacement}
              >
                Cancel
              </Button>
              <Button
                size="compact"
                variant="primary"
                disabled={linearSaving || !draft.trim()}
                data-testid="settings-linear-token-save"
                onClick={saveReplacement}
              >
                {linearSaving ? 'Saving…' : 'Save'}
              </Button>
            </>
          ) : savedState ? (
            <Button
              ref={removeButtonRef}
              size="compact"
              variant="ghost-destructive"
              disabled={linearSaving}
              data-testid="settings-linear-token-remove"
              onClick={() => setRemoveOpen(true)}
            >
              Remove
            </Button>
          ) : null}
        </>
      }
    >
      <SecureStorageNotice
        failure={linearStorageFailure}
        retrying={linearSaving}
        onRetry={(): void => {
          // A write the user has since edited over or canceled is not
          // repeated; Retry re-reads storage instead.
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
            // A failed removal shows on the row, like a failed save.
            void commitLinearCredential('').then(() => setRemoveOpen(false));
          }}
        />
      ) : null}
    </SettingsRow>
  );
}
