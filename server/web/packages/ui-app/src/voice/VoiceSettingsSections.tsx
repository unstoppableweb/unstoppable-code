'use client';

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import type {
  VoiceAgentModelChoices,
  VoiceChoiceOption,
  VoiceFeaturesClient,
  VoicePreferences,
} from '@canopy/app-core/client';
import type { VoiceModelStatus } from '@canopy/protocol/canopy-core';
import {
  Button,
  MODEL_REPLACED_CHOOSE_MODEL_LABEL,
  Notice,
  NoticeButton,
  ProgressBar,
  SegmentedControl,
  SettingsRowsGroup,
  SettingsRowsRow,
  SettingsRowsSection,
  SettingsSelect,
  type SettingsSelectItem,
  StatusLabel,
  ToggleSwitch,
} from '@canopy/ui-shared/components';
import { useReadAloudTurnState, useVoiceFeatures } from './use-voice-features';

/** What Preview reads, under its own read aloud key. */
const PREVIEW_KEY = 'voice-settings-preview';
const PREVIEW_TEXT = 'Hi! This is how replies sound when you read them aloud.';

/** Speaking speeds Settings offers. */
const SPEEDS = ['0.75', '1', '1.25', '1.5', '2'] as const;
type SpeedValue = (typeof SPEEDS)[number];

function speedValue(speed: number): SpeedValue {
  return SPEEDS.find((value) => Number(value) === speed) ?? '1';
}

/** A download size as the recognition model's row says it: `106 MB`. */
function formatSize(bytes: number): string {
  const megabytes = bytes / 1_000_000;
  return megabytes >= 10
    ? `${Math.round(megabytes)} MB`
    : `${megabytes.toFixed(1)} MB`;
}

/** How often the model's status is read while it downloads. */
const DOWNLOAD_POLL_MS = 500;

function percentOf(status: VoiceModelStatus): number {
  const total = status.progress?.totalBytes ?? 0;
  if (total <= 0) return 0;
  return Math.min(
    100,
    Math.floor(((status.progress?.receivedBytes ?? 0) / total) * 100),
  );
}

/**
 * The voices' status, read on mount and again every half second while they
 * download or are checked, and after each action.
 */
function useVoiceModelStatus(voice: VoiceFeaturesClient): {
  readonly status: VoiceModelStatus | null;
  readonly busy: boolean;
  readonly error: string | null;
  readonly act: (action: () => Promise<VoiceModelStatus>) => void;
} {
  const [status, setStatus] = useState<VoiceModelStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const working =
    status?.state === 'downloading' || status?.state === 'verifying';

  useEffect(() => {
    let cancelled = false;
    const read = (): void => {
      void voice.model.status().then(
        (next) => {
          if (!cancelled) setStatus(next);
        },
        (failure: unknown) => {
          if (!cancelled)
            setError(
              failure instanceof Error
                ? failure.message
                : "Couldn't read the voices' status.",
            );
        },
      );
    };
    read();
    if (!working) {
      return (): void => {
        cancelled = true;
      };
    }
    const timer = setInterval(read, DOWNLOAD_POLL_MS);
    return (): void => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [voice, working]);

  const act = useCallback((action: () => Promise<VoiceModelStatus>): void => {
    setBusy(true);
    setError(null);
    void action()
      .then(setStatus, (failure: unknown) =>
        setError(
          failure instanceof Error ? failure.message : 'That didn’t work.',
        ),
      )
      .finally(() => setBusy(false));
  }, []);

  return { status, busy, error, act };
}

/** The voices' row: status, download progress, Download, Cancel, Remove. */
function VoiceModelRow({
  voice,
}: {
  readonly voice: VoiceFeaturesClient;
}): JSX.Element | null {
  const { status, busy, error, act } = useVoiceModelStatus(voice);
  if (!status?.model) return null;
  const size = formatSize(status.model.sizeBytes);
  const download = (
    <Button
      size="compact"
      variant="primary"
      onClick={() => act(() => voice.model.install())}
      disabled={busy || !status.sourceConfigured}
      data-testid="voice-model-download"
    >
      Download ({size})
    </Button>
  );
  let description: JSX.Element;
  let control: JSX.Element | null;
  switch (status.state) {
    case 'installed':
      description = (
        <span className="font-medium fg-success">
          Downloaded. Voice works offline.
        </span>
      );
      control = (
        <Button
          size="compact"
          variant="secondary"
          onClick={() => act(() => voice.model.remove())}
          disabled={busy}
          data-testid="voice-model-remove"
        >
          Remove voices
        </Button>
      );
      break;
    case 'downloading':
    case 'verifying': {
      const percent = percentOf(status);
      const label =
        status.state === 'verifying' ? 'Checking files' : 'Downloading';
      description = (
        <span className="flex flex-col gap-1.5">
          <span>
            {label}… {formatSize(status.progress?.receivedBytes ?? 0)} of {size}
          </span>
          <ProgressBar
            value={percent}
            label={`${label} the voices`}
            hideLabel
            size="compact"
            valueText={`${percent}%`}
            dataTestId="voice-model-progress"
          />
        </span>
      );
      control = (
        <Button
          size="compact"
          variant="secondary"
          onClick={() => act(() => voice.model.cancel())}
          disabled={busy}
          data-testid="voice-model-cancel"
        >
          Cancel download
        </Button>
      );
      break;
    }
    case 'failed':
      description = (
        <StatusLabel tone="attention">
          {status.failure?.code === 'sourceUnavailable'
            ? 'This build has no download location for the voices.'
            : `Download failed. ${status.failure?.message ?? ''}`.trim()}
        </StatusLabel>
      );
      control = status.sourceConfigured ? download : null;
      break;
    default:
      description = (
        <span>
          {status.sourceConfigured
            ? 'Not downloaded. Downloads the first time you use read aloud or voice mode.'
            : "Not downloaded. This build doesn't download them."}
        </span>
      );
      control = download;
  }
  return (
    <SettingsRowsRow
      label={status.model.displayName}
      dataTestId="voice-model-row"
      description={
        error ? (
          <StatusLabel tone="attention" data-testid="voice-model-error">
            {error}
          </StatusLabel>
        ) : (
          description
        )
      }
      control={control}
    />
  );
}

/**
 * The voice and speed. A change shows and saves at once; when its save
 * fails, the controls go back to what is stored and `saveFailed` is set
 * until the next change. `whenSaved` resolves once every change so far
 * settled: true when none of them failed meanwhile.
 */
function useSavedVoicePreferences(voice: VoiceFeaturesClient): {
  readonly preferences: VoicePreferences | null;
  readonly saveFailed: boolean;
  readonly save: (patch: Partial<VoicePreferences>) => void;
  readonly whenSaved: () => Promise<boolean>;
} {
  const [preferences, setPreferences] = useState<VoicePreferences | null>(null);
  const [saveFailed, setSaveFailed] = useState(false);
  const saves = useRef<Promise<void>>(Promise.resolve());
  const changes = useRef(0);
  const failures = useRef(0);
  /** A save failed while a later change was still saving. */
  const stale = useRef(false);

  useEffect(() => {
    let cancelled = false;
    void voice.preferences.get().then((next) => {
      if (!cancelled) setPreferences(next);
    });
    return (): void => {
      cancelled = true;
    };
  }, [voice]);

  const save = useCallback(
    (patch: Partial<VoicePreferences>): void => {
      changes.current += 1;
      const change = changes.current;
      setPreferences((current) =>
        current ? { ...current, ...patch } : current,
      );
      setSaveFailed(false);
      /** Shows what is stored, once the last change settled. */
      const showStored = async (): Promise<void> => {
        if (change !== changes.current) return;
        stale.current = false;
        const stored = await voice.preferences.get().catch(() => null);
        if (stored && change === changes.current) setPreferences(stored);
      };
      const saved = voice.preferences.set(patch).then(
        async () => {
          if (stale.current) await showStored();
        },
        async () => {
          failures.current += 1;
          stale.current = true;
          setSaveFailed(true);
          await showStored();
        },
      );
      saves.current = Promise.all([saves.current, saved]).then(() => undefined);
    },
    [voice],
  );

  const whenSaved = useCallback(async (): Promise<boolean> => {
    const before = failures.current;
    await saves.current;
    return failures.current === before;
  }, []);

  return { preferences, saveFailed, save, whenSaved };
}

/**
 * The voice picker with Preview, and the speaking speed. A change saves at
 * once, and Preview waits for it: main reads the voice when a session
 * starts, so Preview plays what the next read aloud will.
 */
function ReadAloudRows({
  voice,
}: {
  readonly voice: VoiceFeaturesClient;
}): JSX.Element {
  const { preferences, saveFailed, save, whenSaved } =
    useSavedVoicePreferences(voice);
  const [voices, setVoices] = useState<
    readonly { readonly id: string; readonly label: string }[]
  >([]);
  const preview = useReadAloudTurnState(voice, PREVIEW_KEY);

  useEffect(() => {
    let cancelled = false;
    void voice.model.status().then((status) => {
      if (!cancelled && status.model) setVoices(status.model.voices);
    });
    return (): void => {
      cancelled = true;
    };
  }, [voice]);

  const previewing = preview.phase !== 'idle' && preview.phase !== 'failed';
  const togglePreview = (): void => {
    if (previewing) {
      voice.readAloud.toggle(PREVIEW_KEY, PREVIEW_TEXT);
      return;
    }
    // A failed save shows its message instead of playing the old voice.
    void whenSaved().then((saved) => {
      if (saved) voice.readAloud.toggle(PREVIEW_KEY, PREVIEW_TEXT);
    });
  };

  return (
    <>
      <SettingsRowsRow
        label="Voice"
        htmlFor="settings-voice-picker"
        dataTestId="voice-picker-row"
        description={
          saveFailed ? (
            <StatusLabel tone="attention" data-testid="voice-save-error">
              Couldn't save that change. Choose it again.
            </StatusLabel>
          ) : preview.phase === 'failed' ? (
            <StatusLabel tone="attention">{preview.message}</StatusLabel>
          ) : preview.phase === 'preparing' ? (
            preview.percent === null ? (
              'Getting voice ready…'
            ) : (
              `Getting voice ready, ${preview.percent}%`
            )
          ) : (
            'The voice that reads replies aloud.'
          )
        }
        control={
          <>
            <Button
              size="compact"
              variant="secondary"
              onClick={togglePreview}
              disabled={preferences === null}
              data-testid="voice-preview"
            >
              {previewing ? 'Stop' : 'Preview'}
            </Button>
            <SettingsSelect
              id="settings-voice-picker"
              aria-label="Voice"
              options={voices.map(({ id, label }) => ({ value: id, label }))}
              // Main falls back to the model's default (first) voice when the
              // stored one isn't installed; show that same voice.
              value={
                preferences === null
                  ? null
                  : voices.some(({ id }) => id === preferences.voice)
                    ? preferences.voice
                    : (voices[0]?.id ?? null)
              }
              onValueChange={(next) => save({ voice: next })}
              disabled={preferences === null || voices.length === 0}
              data-testid="voice-picker"
            />
          </>
        }
      />
      <SettingsRowsRow
        label="Speaking speed"
        dataTestId="voice-speed-row"
        control={
          <SegmentedControl
            label="Speaking speed"
            value={preferences ? speedValue(preferences.speed) : null}
            options={SPEEDS.map((value) => ({
              value,
              label: `${value}×`,
              dataTestId: `voice-speed-${value}`,
            }))}
            onChange={(next) => save({ speed: Number(next) })}
            disabled={preferences === null}
            dataTestId="voice-speed"
          />
        }
      />
    </>
  );
}

/** The Default choice's value in Settings' voice mode pickers. */
const DEFAULT_CHOICE = 'default';

type UnavailableAgentModel = NonNullable<VoiceAgentModelChoices['unavailable']>;

/**
 * The voice agent model picker's items (CAN-8635): a saved model the host
 * no longer offers, shown as unavailable as Settings, Models shows one,
 * then the Small tasks model and the host's models by provider.
 */
function agentModelItems(
  choices: VoiceAgentModelChoices | null,
  unavailable: UnavailableAgentModel | null,
): SettingsSelectItem[] {
  return [
    ...(unavailable
      ? [{ value: unavailable.id, label: `${unavailable.label} (unavailable)` }]
      : []),
    // The same name Settings gives the model this follows.
    { value: DEFAULT_CHOICE, label: 'Small tasks model' },
    ...(choices?.groups ?? []).map((group) => ({
      label: group.label,
      options: group.options.map(({ id, label }) => ({ value: id, label })),
    })),
  ];
}

/**
 * Under the voice agent model row while its saved model can't run. Voice
 * mode never answers with another model in its place, so the warning says
 * it can't answer, and Choose a model opens the picker.
 */
function UnavailableAgentModelNotice({
  model,
  onChooseModel,
}: {
  readonly model: UnavailableAgentModel;
  readonly onChooseModel: () => void;
}): JSX.Element {
  return (
    <Notice
      intent="attention"
      title={`${model.label} isn't available on this computer right now`}
      data-testid="voice-agent-model-unavailable"
      actions={
        <NoticeButton
          variant="secondary"
          onClick={onChooseModel}
          data-testid="voice-agent-model-unavailable-choose-model"
        >
          {MODEL_REPLACED_CHOOSE_MODEL_LABEL}
        </NoticeButton>
      }
    >
      {model.localModel
        ? "Voice mode can't answer until you start Ollama or choose another model."
        : "Voice mode can't answer until you choose another model."}
    </Notice>
  );
}

/**
 * Voice mode's settings (CAN-8468): the voice agent's model (the quick-tasks
 * model unless the person picks another), whether it asks before handing
 * work off, and the microphone it listens with. A change saves at once.
 */
function VoiceModeRows({
  voice,
}: {
  readonly voice: VoiceFeaturesClient;
}): JSX.Element {
  const [preferences, setPreferences] = useState<VoicePreferences | null>(null);
  const [models, setModels] = useState<VoiceAgentModelChoices | null>(null);
  const [microphones, setMicrophones] = useState<readonly VoiceChoiceOption[]>(
    [],
  );
  const modelPickerRef = useRef<HTMLButtonElement>(null);
  const savedModel = preferences?.agentModel ?? null;

  // Read again for each saved model: the host says whether it still offers it.
  useEffect(() => {
    let cancelled = false;
    void voice.agentModels(savedModel).then((next) => {
      if (!cancelled) setModels(next);
    });
    return (): void => {
      cancelled = true;
    };
  }, [voice, savedModel]);

  useEffect(() => {
    let cancelled = false;
    void voice.preferences.get().then((next) => {
      if (!cancelled) setPreferences(next);
    });
    void voice.microphones().then(
      (next) => {
        if (!cancelled) setMicrophones(next);
      },
      () => undefined,
    );
    return (): void => {
      cancelled = true;
    };
  }, [voice]);

  const save = (patch: Partial<VoicePreferences>): void => {
    setPreferences((current) => (current ? { ...current, ...patch } : current));
    void voice.preferences.set(patch);
  };
  // Only the answer for the model saved now: a reply for the one before
  // may still be showing.
  const unavailable =
    models?.unavailable && models.unavailable.id === savedModel
      ? models.unavailable
      : null;

  return (
    <>
      <SettingsRowsRow
        label="Voice agent model"
        htmlFor="settings-voice-agent-model"
        dataTestId="voice-agent-model-row"
        description="Answers you in voice mode and reads the chat's recent messages to do it. Real work goes to the chat's own agent."
        control={
          <SettingsSelect
            ref={modelPickerRef}
            id="settings-voice-agent-model"
            aria-label="Voice agent model"
            options={agentModelItems(models, unavailable)}
            value={
              preferences === null
                ? null
                : (preferences.agentModel ?? DEFAULT_CHOICE)
            }
            onValueChange={(next) =>
              save({ agentModel: next === DEFAULT_CHOICE ? null : next })
            }
            disabled={preferences === null}
            data-testid="voice-agent-model"
          />
        }
      >
        {unavailable ? (
          <UnavailableAgentModelNotice
            model={unavailable}
            onChooseModel={(): void => {
              modelPickerRef.current?.focus();
              modelPickerRef.current?.click();
            }}
          />
        ) : null}
      </SettingsRowsRow>
      <SettingsRowsRow
        label="Ask before handing off"
        htmlFor="settings-voice-handoff-asks-first"
        dataTestId="voice-handoff-asks-first-row"
        description="The voice agent checks with you before it sends work to the chat's agent."
        control={
          <ToggleSwitch
            id="settings-voice-handoff-asks-first"
            label="Ask before handing off"
            checked={preferences?.handoffAsksFirst === true}
            disabled={preferences === null}
            onChange={(next) => save({ handoffAsksFirst: next })}
            dataTestId="voice-handoff-asks-first"
          />
        }
      />
      <SettingsRowsRow
        label="Microphone"
        htmlFor="settings-voice-microphone"
        dataTestId="voice-microphone-row"
        description="What voice mode listens with."
        control={
          <SettingsSelect
            id="settings-voice-microphone"
            aria-label="Microphone"
            options={[
              { value: DEFAULT_CHOICE, label: 'System default' },
              ...microphones.map(({ id, label }) => ({ value: id, label })),
            ]}
            value={
              preferences === null
                ? null
                : microphones.some(({ id }) => id === preferences.microphoneId)
                  ? (preferences.microphoneId ?? DEFAULT_CHOICE)
                  : DEFAULT_CHOICE
            }
            onValueChange={(next) =>
              save({ microphoneId: next === DEFAULT_CHOICE ? null : next })
            }
            disabled={preferences === null}
            data-testid="voice-microphone"
          />
        }
      />
    </>
  );
}

/**
 * The Voice settings tab's shared sections (CAN-8467, CAN-8468): the voice
 * and its speed, voice mode's settings, then the speech models voice
 * features download. Renders nothing
 * where voice features are unavailable or off. Hosts add their own rows
 * after these (desktop's Dictation).
 */
export function VoiceSettingsSections({
  modelRows,
}: {
  /** Host rows after the voices' row, such as another speech model's. */
  readonly modelRows?: ReactNode;
} = {}): JSX.Element | null {
  const voice = useVoiceFeatures();
  if (voice === null) return null;
  return (
    <>
      <SettingsRowsSection title="Read aloud" dataTestId="voice-read-aloud">
        <SettingsRowsGroup>
          <ReadAloudRows voice={voice} />
        </SettingsRowsGroup>
      </SettingsRowsSection>
      <SettingsRowsSection title="Voice mode" dataTestId="voice-mode-settings">
        <SettingsRowsGroup>
          <VoiceModeRows voice={voice} />
        </SettingsRowsGroup>
      </SettingsRowsSection>
      <SettingsRowsSection
        title="Speech models"
        description="Voice features run on this computer. These files download once."
        dataTestId="voice-speech-models"
      >
        <SettingsRowsGroup>
          <VoiceModelRow voice={voice} />
          {modelRows}
        </SettingsRowsGroup>
      </SettingsRowsSection>
    </>
  );
}
