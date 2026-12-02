'use client';

import {
  useCallback,
  useEffect,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import type {
  VoiceChoiceOption,
  VoiceFeaturesClient,
  VoicePreferences,
} from '@canopy/app-core/client';
import type { VoiceModelStatus } from '@canopy/protocol/canopy-core';
import {
  Button,
  ProgressBar,
  SegmentedControl,
  SettingsRowsGroup,
  SettingsRowsRow,
  SettingsRowsSection,
  SettingsSelect,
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
 * The voice picker with Preview, and the speaking speed. A change saves at
 * once, so Preview always plays what the next read aloud will.
 */
function ReadAloudRows({
  voice,
}: {
  readonly voice: VoiceFeaturesClient;
}): JSX.Element {
  const [preferences, setPreferences] = useState<VoicePreferences | null>(null);
  const [voices, setVoices] = useState<
    readonly { readonly id: string; readonly label: string }[]
  >([]);
  const preview = useReadAloudTurnState(voice, PREVIEW_KEY);

  useEffect(() => {
    let cancelled = false;
    void voice.preferences.get().then((next) => {
      if (!cancelled) setPreferences(next);
    });
    void voice.model.status().then((status) => {
      if (!cancelled && status.model) setVoices(status.model.voices);
    });
    return (): void => {
      cancelled = true;
    };
  }, [voice]);

  const save = (patch: Partial<VoicePreferences>): void => {
    setPreferences((current) => (current ? { ...current, ...patch } : current));
    void voice.preferences.set(patch);
  };
  const previewing = preview.phase !== 'idle' && preview.phase !== 'failed';

  return (
    <>
      <SettingsRowsRow
        label="Voice"
        htmlFor="settings-voice-picker"
        dataTestId="voice-picker-row"
        description={
          preview.phase === 'failed' ? (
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
              onClick={() => voice.readAloud.toggle(PREVIEW_KEY, PREVIEW_TEXT)}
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
  const [models, setModels] = useState<readonly VoiceChoiceOption[]>([]);
  const [microphones, setMicrophones] = useState<readonly VoiceChoiceOption[]>(
    [],
  );

  useEffect(() => {
    let cancelled = false;
    void voice.preferences.get().then((next) => {
      if (!cancelled) setPreferences(next);
    });
    void voice.agentModels().then((next) => {
      if (!cancelled) setModels(next);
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

  return (
    <>
      <SettingsRowsRow
        label="Voice agent model"
        htmlFor="settings-voice-agent-model"
        dataTestId="voice-agent-model-row"
        description="Answers you in voice mode and reads the chat's recent messages to do it. Real work goes to the chat's own agent."
        control={
          <SettingsSelect
            id="settings-voice-agent-model"
            aria-label="Voice agent model"
            options={[
              // The same name Settings gives the model this follows.
              { value: DEFAULT_CHOICE, label: 'Small tasks model' },
              ...models.map(({ id, label }) => ({ value: id, label })),
            ]}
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
      />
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
