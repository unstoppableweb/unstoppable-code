import {
  type JSX,
  type KeyboardEvent as ReactKeyboardEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';
import type {
  GlobalFocusShortcutFailureReason,
  GlobalFocusShortcutStatus,
  GlobalFocusShortcutUpdateRequest,
} from '@canopy/desktop-shared/types';
import {
  acceleratorFromKeyboardEvent,
  formatAcceleratorForDisplay,
  GLOBAL_FOCUS_SHORTCUT_DEFAULT_ACCELERATOR,
  validateGlobalShortcut,
  type ShortcutPlatform,
} from '@canopy/desktop-shared/lib/global-shortcut-accelerator';
import {
  Button,
  ErrorBanner,
  FieldError,
  Kbd,
  SettingsShortcutRow,
} from '@canopy/ui-shared/components';
import { useCurrentUiStateReporter } from '@/hooks/useCurrentUiStateReporter';
import { getLabsFeatureEnabled } from '@/stores/labsExperimentsStore';
import { PROMPT_STASH_EXPERIMENT_ID } from '@canopy/desktop-shared/lib/labs-experiments';
import {
  findInAppShortcutConflict,
  GLOBAL_FOCUS_SHORTCUT_SETTINGS_TARGET,
  rendererShortcutPlatform,
} from '@/lib/globalFocusShortcut';
import {
  currentPromptStashShortcut,
  isSameChord,
} from '@/lib/promptStashShortcut';
import {
  formatGlobalFocusShortcutForDisplay,
  useGlobalFocusShortcutStatus,
  useGlobalFocusShortcutStore,
} from '@/stores/globalFocusShortcutStore';
import {
  SettingsDescriptionLoading,
  SettingsGroup,
  SettingsRow,
  SettingsSection,
  SettingsTextField,
} from './SettingsLayout';

const LABEL = 'Open the app from anywhere';
const DESCRIPTION = 'Works while you are in any other app.';

interface RecorderState {
  accelerator: string | null;
  problem: string | null;
}

function modifierHint(platform: ShortcutPlatform): string {
  return platform === 'darwin' ? '⌘' : 'Ctrl or Alt';
}

function problemFor(
  reason: GlobalFocusShortcutFailureReason,
  platform: ShortcutPlatform,
): string {
  switch (reason) {
    case 'needs-modifier':
      return `Add a modifier key such as ${modifierHint(platform)}`;
    case 'reserved':
      return 'Reserved by your system. Choose another shortcut';
    case 'in-use':
      return 'Another app is using it. Try a different shortcut';
    case 'invalid':
      return 'Choose another shortcut';
  }
}

function promptStashConflict(
  accelerator: string,
  platform: ShortcutPlatform,
): string | null {
  const stash = getLabsFeatureEnabled(PROMPT_STASH_EXPERIMENT_ID)
    ? currentPromptStashShortcut()
    : null;
  return stash !== null && isSameChord(accelerator, stash, platform)
    ? 'Already used by Stash or restore draft'
    : null;
}

function validateRecorded(
  accelerator: string,
  platform: ShortcutPlatform,
): string | null {
  const validation = validateGlobalShortcut(accelerator, platform);
  if (!validation.ok) return problemFor(validation.reason, platform);
  const stashConflict = promptStashConflict(validation.accelerator, platform);
  if (stashConflict !== null) return stashConflict;
  const conflict = findInAppShortcutConflict(
    formatAcceleratorForDisplay(validation.accelerator, platform),
    platform,
  );
  if (conflict === null) return null;
  return `Already used by ${conflict.title}`;
}

function statusText(
  status: GlobalFocusShortcutStatus | null,
  chord: string,
): string {
  if (status === null || !status.enabled || status.registered) {
    return DESCRIPTION;
  }
  switch (status.failure) {
    case 'in-use':
      return `Not working. Another app is using ${chord}.`;
    case 'reserved':
      return `Not working. ${chord} is reserved by your system.`;
    case 'needs-modifier':
      return 'Not working. Choose a shortcut with a modifier key.';
    case 'invalid':
      return 'Not working. Choose another shortcut.';
    case undefined:
      return 'Not working.';
  }
}

export function GlobalFocusShortcutSection(): JSX.Element {
  return (
    <SettingsSection title="System-wide">
      <SettingsGroup>
        <GlobalFocusShortcutRow />
      </SettingsGroup>
    </SettingsSection>
  );
}

function GlobalFocusShortcutRow(): JSX.Element {
  const { status, hydrated, busy } = useGlobalFocusShortcutStatus();
  const platform = status?.platform ?? rendererShortcutPlatform();
  const chord = formatGlobalFocusShortcutForDisplay(status);
  const enabled = status?.enabled ?? false;
  const [recorder, setRecorder] = useState<RecorderState | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const recorderInput = useRef<HTMLInputElement | null>(null);
  const recording = recorder !== null;

  useEffect(() => {
    if (recording) recorderInput.current?.focus();
  }, [recording]);

  useCurrentUiStateReporter('settings.globalFocusShortcut', {
    loaded: hydrated,
    enabled,
    shortcut: chord,
    registered: status?.registered ?? false,
    recording,
  });

  const update = useCallback(
    async (request: GlobalFocusShortcutUpdateRequest): Promise<boolean> => {
      setSaveError(null);
      let response: Awaited<
        ReturnType<
          ReturnType<typeof useGlobalFocusShortcutStore.getState>['update']
        >
      >;
      try {
        response = await useGlobalFocusShortcutStore.getState().update(request);
      } catch {
        setSaveError("Couldn't save the shortcut. Try again.");
        return false;
      }
      if (response === null || response.ok) return true;
      const refused = formatAcceleratorForDisplay(
        response.accelerator,
        platform,
      );
      setSaveError(
        `Couldn't use ${refused}. ${problemFor(response.reason, platform)}.`,
      );
      return false;
    },
    [platform],
  );

  const stopRecording = useCallback((): void => {
    setRecorder(null);
    setSaveError(null);
  }, []);

  const saveRecorded = useCallback(
    (accelerator: string): void => {
      void update({ accelerator, enabled: true }).then((ok) => {
        if (ok) setRecorder(null);
      });
    },
    [update],
  );

  const handleRecorderKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLInputElement>): void => {
      const bare =
        !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey;
      if (
        event.code === 'Tab' &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey
      ) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      if (bare && event.code === 'Escape') {
        stopRecording();
        return;
      }
      const accelerator = acceleratorFromKeyboardEvent(event, platform);
      if (accelerator === null) return;
      setSaveError(null);
      const problem = validateRecorded(accelerator, platform);
      setRecorder({ accelerator, problem });
      if (problem === null) saveRecorded(accelerator);
    },
    [platform, saveRecorded, stopRecording],
  );

  const handleTurnOff = useCallback((): void => {
    void update({ enabled: false }).then((ok) => {
      if (ok) setRecorder(null);
    });
  }, [update]);

  const handleReset = useCallback((): void => {
    const conflict = promptStashConflict(
      GLOBAL_FOCUS_SHORTCUT_DEFAULT_ACCELERATOR,
      platform,
    );
    if (conflict !== null) {
      setSaveError(`Couldn't reset the shortcut. ${conflict}.`);
      return;
    }
    void update({
      accelerator: GLOBAL_FOCUS_SHORTCUT_DEFAULT_ACCELERATOR,
      enabled: true,
    }).then((ok) => {
      if (ok) setRecorder(null);
    });
  }, [platform, update]);

  const description = hydrated ? (
    <span data-testid="global-focus-shortcut-status" aria-live="polite">
      {statusText(status, chord)}
    </span>
  ) : (
    <SettingsDescriptionLoading />
  );

  if (recorder === null) {
    return (
      <SettingsShortcutRow
        label={LABEL}
        description={description}
        shortcut={enabled ? chord : null}
        onClick={(): void => {
          setSaveError(null);
          setRecorder({ accelerator: null, problem: null });
        }}
        disabled={!hydrated || busy}
        dataTestId={GLOBAL_FOCUS_SHORTCUT_SETTINGS_TARGET}
        buttonTestId="global-focus-shortcut-change"
        keysTestId="global-focus-shortcut-chord"
      />
    );
  }

  const preview =
    recorder.accelerator === null
      ? null
      : formatAcceleratorForDisplay(recorder.accelerator, platform);
  const isDefault =
    status?.accelerator === GLOBAL_FOCUS_SHORTCUT_DEFAULT_ACCELERATOR;
  return (
    <SettingsRow
      label={LABEL}
      dataTestId={GLOBAL_FOCUS_SHORTCUT_SETTINGS_TARGET}
      description={
        recorder.problem !== null ? (
          <FieldError
            id="global-focus-shortcut-validation"
            data-testid="global-focus-shortcut-validation"
          >
            {recorder.problem}
          </FieldError>
        ) : (
          'Hold the modifier keys and press a key. Esc cancels.'
        )
      }
    >
      <div
        className="flex items-center gap-2"
        data-testid="global-focus-shortcut-recorder-panel"
      >
        <div className="min-w-0 flex-1">
          <SettingsTextField
            ref={recorderInput}
            type="text"
            width="full"
            readOnly
            value=""
            placeholder="Press new keys"
            aria-label="Press the new shortcut"
            aria-describedby={
              recorder.problem !== null
                ? 'global-focus-shortcut-validation'
                : undefined
            }
            data-testid="global-focus-shortcut-recorder"
            onKeyDown={handleRecorderKeyDown}
          />
        </div>
        {preview !== null ? (
          <span data-testid="global-focus-shortcut-preview">
            <Kbd shortcut={[preview]} data-testid="shortcut-keys" />
          </span>
        ) : null}
        {enabled ? (
          <Button
            size="compact"
            variant="ghost"
            data-testid="global-focus-shortcut-turn-off"
            disabled={busy}
            onClick={handleTurnOff}
          >
            Turn off
          </Button>
        ) : null}
        {!isDefault ? (
          <Button
            size="compact"
            variant="ghost"
            data-testid="global-focus-shortcut-reset"
            disabled={busy}
            onClick={handleReset}
          >
            Reset
          </Button>
        ) : null}
        <Button
          size="compact"
          variant="secondary"
          data-testid="global-focus-shortcut-cancel"
          onClick={stopRecording}
        >
          Cancel
        </Button>
      </div>
      <ErrorBanner
        errorSource="global-focus-shortcut-error"
        className=""
        error={saveError}
        testId="global-focus-shortcut-error"
      />
    </SettingsRow>
  );
}
