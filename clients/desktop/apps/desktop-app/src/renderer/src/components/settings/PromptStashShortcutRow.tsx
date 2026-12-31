import {
  type JSX,
  type KeyboardEvent as ReactKeyboardEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';
import {
  acceleratorFromKeyboardEvent,
  formatAcceleratorForDisplay,
} from '@canopy/protocol/shortcuts';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import {
  Button,
  ErrorBanner,
  FieldError,
  Kbd,
  SettingsShortcutRow,
} from '@canopy/ui-shared/components';
import { rendererShortcutPlatform } from '@/lib/globalFocusShortcut';
import {
  FOCUS_SHORTCUT_TITLE,
  isSameChord,
  PROMPT_STASH_DEFAULT_ACCELERATOR,
  promptStashShortcutProblem,
  savePromptStashShortcut,
  usePromptStashShortcut,
} from '@/lib/promptStashShortcut';
import { useGlobalFocusShortcutStatus } from '@/stores/globalFocusShortcutStore';
import { SettingsRow, SettingsTextField } from './SettingsLayout';

interface RecorderState {
  readonly accelerator: string | null;
  readonly problem: string | null;
}

const TEST_ID = 'shortcut-row-stash-prompt';

export function PromptStashShortcutRow({
  label,
}: {
  readonly label: string;
}): JSX.Element {
  const platform = rendererShortcutPlatform();
  const chord = usePromptStashShortcut();
  const { status: focusStatus } = useGlobalFocusShortcutStatus();
  const [recorder, setRecorder] = useState<RecorderState | null>(null);
  const [busy, setBusy] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const recorderInput = useRef<HTMLInputElement | null>(null);
  const recording = recorder !== null;
  const focusChord =
    focusStatus?.enabled === true ? focusStatus.accelerator : null;
  const takenByFocus =
    chord !== null &&
    focusChord !== null &&
    isSameChord(chord, focusChord, platform)
      ? `Already used by ${FOCUS_SHORTCUT_TITLE}. Choose another shortcut.`
      : null;

  useEffect(() => {
    if (recording) recorderInput.current?.focus();
  }, [recording]);

  const save = useCallback((next: string | null): void => {
    setBusy(true);
    setSaveError(null);
    void (async (): Promise<void> => {
      try {
        await savePromptStashShortcut(next);
        setRecorder(null);
      } catch (error) {
        reportClientAppError(error);
        setSaveError("Couldn't save the shortcut. Try again.");
      } finally {
        setBusy(false);
      }
    })();
  }, []);

  const stopRecording = useCallback((): void => {
    setRecorder(null);
    setSaveError(null);
  }, []);

  const handleRecorderKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLInputElement>): void => {
      if (
        event.code === 'Tab' &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey
      )
        return;
      event.preventDefault();
      event.stopPropagation();
      const bare =
        !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey;
      if (bare && event.code === 'Escape') {
        stopRecording();
        return;
      }
      const accelerator = acceleratorFromKeyboardEvent(event, platform);
      if (accelerator === null) return;
      const problem = promptStashShortcutProblem(
        accelerator,
        platform,
        focusChord,
      );
      setRecorder({ accelerator, problem });
      if (problem === null) save(accelerator);
    },
    [focusChord, platform, save, stopRecording],
  );

  const reset = (): void => {
    const problem = promptStashShortcutProblem(
      PROMPT_STASH_DEFAULT_ACCELERATOR,
      platform,
      focusChord,
    );
    if (problem === null) save(PROMPT_STASH_DEFAULT_ACCELERATOR);
    else
      setRecorder({ accelerator: PROMPT_STASH_DEFAULT_ACCELERATOR, problem });
  };

  const shown =
    chord === null ? null : formatAcceleratorForDisplay(chord, platform);

  if (recorder === null) {
    return (
      <SettingsShortcutRow
        label={label}
        shortcut={shown}
        {...(takenByFocus !== null
          ? {
              description: (
                <FieldError
                  id="prompt-stash-shortcut-conflict"
                  data-testid="prompt-stash-shortcut-validation"
                >
                  {takenByFocus}
                </FieldError>
              ),
            }
          : {})}
        onClick={(): void => {
          setSaveError(null);
          setRecorder({ accelerator: null, problem: null });
        }}
        disabled={busy}
        dataTestId={TEST_ID}
        buttonTestId="prompt-stash-shortcut-change"
        keysTestId="prompt-stash-shortcut-chord"
      />
    );
  }

  const preview =
    recorder.accelerator === null
      ? null
      : formatAcceleratorForDisplay(recorder.accelerator, platform);
  return (
    <SettingsRow
      label={label}
      dataTestId={TEST_ID}
      description={
        recorder.problem !== null ? (
          <FieldError
            id="prompt-stash-shortcut-validation"
            data-testid="prompt-stash-shortcut-validation"
          >
            {recorder.problem}
          </FieldError>
        ) : (
          'Hold the modifier keys and press a key. Esc cancels.'
        )
      }
    >
      <div className="flex items-center gap-2">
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
                ? 'prompt-stash-shortcut-validation'
                : undefined
            }
            data-testid="prompt-stash-shortcut-recorder"
            onKeyDown={handleRecorderKeyDown}
          />
        </div>
        {preview !== null ? (
          <Kbd shortcut={[preview]} data-testid="shortcut-keys" />
        ) : null}
        {chord !== null ? (
          <Button
            size="compact"
            variant="ghost"
            data-testid="prompt-stash-shortcut-turn-off"
            disabled={busy}
            onClick={(): void => save(null)}
          >
            Turn off
          </Button>
        ) : null}
        {chord !== PROMPT_STASH_DEFAULT_ACCELERATOR ? (
          <Button
            size="compact"
            variant="ghost"
            data-testid="prompt-stash-shortcut-reset"
            disabled={busy}
            onClick={reset}
          >
            Reset
          </Button>
        ) : null}
        <Button
          size="compact"
          variant="secondary"
          data-testid="prompt-stash-shortcut-cancel"
          onClick={stopRecording}
        >
          Cancel
        </Button>
      </div>
      <ErrorBanner
        errorSource="prompt-stash-shortcut-error"
        className=""
        error={saveError}
        errorRecordingDisabled
        testId="prompt-stash-shortcut-error"
      />
    </SettingsRow>
  );
}
