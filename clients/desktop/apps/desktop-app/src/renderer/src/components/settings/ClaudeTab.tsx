import { toAppError } from '@canopy/protocol/app-errors';
import {
  reportClientAppError,
  resolveClientAppError,
} from '@canopy/desktop-instrumentation/client';
import { DesktopErrorBanner } from '@/components/shared/DesktopErrorBanner';
import { inlineFailure, type InlineFailure } from '@/lib/inline-app-error';
import { ORCHESTRATOR_LABEL } from '@canopy/protocol';
import {
  CLAUDE_MAX_TURNS_MIN,
  CLAUDE_MAX_TURNS_MAX,
} from '@canopy/desktop-shared/constants/preferences';
import { type JSX, useCallback, useEffect, useRef, useState } from 'react';
import type {
  ChatInterfaceMode,
  PreferencesData,
} from '@canopy/desktop-shared/types';
import { useAppAdvisorStore } from '@/stores/appAdvisorStore';
import { brandText } from '@/lib/brand';
import { useChatStore } from '@/stores/chatStore';
import { useClaudeAuthStatus } from '@/hooks/useClaudeAuthStatus';
import {
  emitPreferencesUpdated,
  subscribePreferencesUpdated,
} from '@/lib/preferences-events';
import { useFeatureFlagsStore } from '@/stores/featureFlagsStore';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import { useClaudeTuiChatsEnabled } from '@/lib/claude-tui-chats';
import {
  Button,
  FieldError,
  SettingsSelect,
  ToggleSwitch,
  type SettingsSelectOption,
} from '@canopy/ui-shared/components';
import { ClaudeModsKillSwitch } from '@canopy/ui-app/capability';
import {
  SettingsGroup,
  SettingsRow,
  SettingsSection,
  SettingsTextField,
} from './SettingsLayout';

const SAVE_FAILED = "Couldn't save Claude settings.";
const TERMINAL_SIGN_IN_REQUIRED = 'Sign in to Claude to use Terminal or Auto.';
const TURN_LIMIT_INVALID =
  'Enter a whole number from 1 to 9,999, or leave it empty for no limit.';

type InterfaceModePreferenceKey =
  | 'defaultChatInterfaceMode'
  | 'defaultStandaloneChatInterfaceMode'
  | 'defaultAppAdvisorInterfaceMode';

type WorkerExecutionMode = 'canopy' | 'terminal';

type WorkerModePreferenceKey =
  | 'canopyBackgroundProcessesMode'
  | 'pipelinesMode';

const WORKER_CONCURRENCY_MIN = 1;
const WORKER_CONCURRENCY_MAX = 16;

/** Where a new Claude chat runs: the app's transcript, the terminal, or both. */
function interfaceModeOptions(
  signedIn: boolean,
): readonly SettingsSelectOption<ChatInterfaceMode>[] {
  return [
    { value: 'canopy', label: brandText.appName },
    { value: 'claude-code', label: 'Terminal', disabled: !signedIn },
    { value: 'auto', label: 'Auto', disabled: !signedIn },
  ];
}

/** Where background and workflow work runs. */
function workerModeOptions(
  signedIn: boolean,
): readonly SettingsSelectOption<WorkerExecutionMode>[] {
  return [
    { value: 'canopy', label: brandText.appName },
    { value: 'terminal', label: 'Terminal', disabled: !signedIn },
  ];
}

/** What the choices mean, said once, over the rows that offer them. */
const RUN_MODE_HELP = `${brandText.appName} runs it here, Terminal in Claude Code. Auto runs each turn in the terminal and shows it in ${brandText.appName}.`;

/** The turn limit as the field shows it: empty means no limit. */
function turnLimitText(value: number | null): string {
  return value === null ? '' : String(value);
}

/**
 * Settings, Providers, Claude's dialog: its own settings, each a plain row
 * on the dialog. The account is on the Providers row that opens this, so it
 * is not repeated. Where Claude's chats and background work run is a section
 * of its own, shown only under its feature flags, with the choices explained
 * once over its rows.
 */
export function ClaudeProviderCard(): JSX.Element {
  const [prefs, setPrefs] = useState<PreferencesData | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [saveError, setSaveError] = useState<InlineFailure | null>(null);
  const [turnLimitInput, setTurnLimitInput] = useState('');
  const [turnLimitError, setTurnLimitError] = useState<string | null>(null);
  const [savingTurnLimit, setSavingTurnLimit] = useState(false);
  const turnLimitSaveQueue = useRef<Promise<void>>(Promise.resolve());
  const pendingTurnLimitSaves = useRef(0);
  useEffect(() => subscribePreferencesUpdated(setPrefs), []);
  const savedTurnLimit = prefs?.claudeMaxTurns;
  useEffect((): void => {
    if (savedTurnLimit === undefined) return;
    setTurnLimitInput(turnLimitText(savedTurnLimit));
    // The field shows the saved limit again: an error about a typed value
    // (kept while a Settings page is hidden) is not about it.
    setTurnLimitError(null);
  }, [savedTurnLimit]);

  const loadModelDefaults = useChatStore((state) => state.loadModelDefaults);
  const claudeTuiWorkersEnabled = useFeatureFlagsStore((state) =>
    state.isEnabled(CLIENT_FEATURE_FLAGS.canopyDesktopClaudeTuiWorkers.key),
  );
  const claudeTuiChatsEnabled = useClaudeTuiChatsEnabled();
  const claudeAuthStatus = useClaudeAuthStatus(0, {
    forceRefreshOnMount: claudeTuiChatsEnabled || claudeTuiWorkersEnabled,
  });
  const claudeAuthenticated = claudeAuthStatus?.authenticated === true;

  const loadPreferences = useCallback((): void => {
    setLoadError(false);
    setSaveError(null);
    void window.api
      .loadPreferences()
      .then((loaded: PreferencesData) => {
        setPrefs(loaded);
      })
      .catch((error: unknown) => {
        reportClientAppError(error);
        setPrefs(null);
        setLoadError(true);
      });
  }, []);

  useEffect(() => {
    loadPreferences();
  }, [loadPreferences]);

  /**
   * One optimistic save: the new value shows at once, the normalized value
   * replaces it, and a failure restores the previous value with its error.
   */
  const commit = useCallback(
    (patch: Partial<PreferencesData>, afterSave?: () => void): void => {
      if (!prefs) return;
      const previous = prefs;
      setPrefs({ ...prefs, ...patch });
      setSaveError(null);
      void window.api
        .savePreferences(patch)
        .then((normalized: PreferencesData) => {
          setPrefs(normalized);
          emitPreferencesUpdated(normalized);
          useAppAdvisorStore.getState().applyPreferences(normalized);
          afterSave?.();
        })
        .catch((error: unknown) => {
          setPrefs(previous);
          const appError = toAppError(resolveClientAppError(error));
          if (appError) setSaveError(inlineFailure(appError, SAVE_FAILED));
        });
    },
    [prefs],
  );

  const commitInterfaceMode = (
    key: InterfaceModePreferenceKey,
    next: ChatInterfaceMode,
  ): void => {
    if (!prefs || prefs[key] === next) return;
    if (next !== 'canopy' && !claudeAuthenticated) {
      setSaveError({ error: TERMINAL_SIGN_IN_REQUIRED });
      return;
    }
    commit({ [key]: next }, () => {
      void loadModelDefaults().catch((error: unknown) => {
        reportClientAppError(error);
      });
    });
  };

  const commitWorkerMode = (
    key: WorkerModePreferenceKey,
    next: WorkerExecutionMode,
  ): void => {
    if (!prefs || prefs[key] === next) return;
    if (next === 'terminal' && !claudeAuthenticated) {
      setSaveError({ error: TERMINAL_SIGN_IN_REQUIRED });
      return;
    }
    commit({ [key]: next });
  };

  const commitWorkerConcurrency = (rawValue: number): void => {
    if (!prefs || !Number.isFinite(rawValue)) return;
    // Mirror the backend clamp (1 to 16) so the optimistic value never
    // displays out of range before the normalized value comes back.
    const next = Math.min(
      WORKER_CONCURRENCY_MAX,
      Math.max(WORKER_CONCURRENCY_MIN, Math.round(rawValue)),
    );
    if (prefs.workerConcurrencyLimit === next) return;
    commit({ workerConcurrencyLimit: next });
  };

  const commitTurnLimit = useCallback(
    (next: number | null): void => {
      if (!prefs) return;
      setTurnLimitError(null);
      if (pendingTurnLimitSaves.current === 0 && prefs.claudeMaxTurns === next)
        return;
      pendingTurnLimitSaves.current += 1;
      setSavingTurnLimit(true);
      setSaveError(null);
      // Saves queue in order, so the last value typed is the one persisted.
      turnLimitSaveQueue.current = turnLimitSaveQueue.current
        .then(async (): Promise<void> => {
          const normalized = await window.api.savePreferences({
            claudeMaxTurns: next,
          });
          setSaveError(null);
          setPrefs(normalized);
          setTurnLimitInput(turnLimitText(normalized.claudeMaxTurns));
          emitPreferencesUpdated(normalized);
          useAppAdvisorStore.getState().applyPreferences(normalized);
        })
        .catch((error: unknown): void => {
          const appError = toAppError(resolveClientAppError(error));
          if (appError) setSaveError(inlineFailure(appError, SAVE_FAILED));
        })
        .finally((): void => {
          pendingTurnLimitSaves.current -= 1;
          if (pendingTurnLimitSaves.current === 0) setSavingTurnLimit(false);
        });
    },
    [prefs],
  );

  const saveTurnLimitInput = (): void => {
    const trimmed = turnLimitInput.trim();
    if (trimmed.length === 0) {
      commitTurnLimit(null);
      return;
    }
    const next = Number(trimmed);
    if (
      !Number.isInteger(next) ||
      next < CLAUDE_MAX_TURNS_MIN ||
      next > CLAUDE_MAX_TURNS_MAX
    ) {
      setTurnLimitError(TURN_LIMIT_INVALID);
      return;
    }
    commitTurnLimit(next);
  };

  return (
    <>
      <SettingsSection ariaLabel="Claude" dataTestId="settings-claude-rows">
        <DesktopErrorBanner
          errorSource="settings-claude-save-error"
          className=""
          error={saveError?.error}
          {...(saveError?.details === undefined
            ? {}
            : { details: saveError.details })}
          onDismiss={(): void => setSaveError(null)}
          testId="settings-claude-save-error"
        />
        <SettingsGroup surface="plain">
          {loadError ? (
            <SettingsRow
              label="Couldn't load Claude settings."
              dataTestId="settings-claude-load-error"
              control={
                <Button
                  size="compact"
                  variant="secondary"
                  onClick={loadPreferences}
                >
                  Try again
                </Button>
              }
            />
          ) : null}
          {prefs ? (
            <SettingsRow
              label="Maximum turns"
              htmlFor="settings-claude-max-turns"
              dataTestId="settings-claude-max-turns-row"
              description="Pause after this many turns and offer Resume. Empty means no limit."
              control={
                <SettingsTextField
                  id="settings-claude-max-turns"
                  type="number"
                  width="compact"
                  min={CLAUDE_MAX_TURNS_MIN}
                  max={CLAUDE_MAX_TURNS_MAX}
                  step={1}
                  placeholder="No limit"
                  value={turnLimitInput}
                  disabled={savingTurnLimit}
                  aria-invalid={turnLimitError !== null}
                  aria-describedby={
                    turnLimitError
                      ? 'settings-claude-max-turns-error'
                      : undefined
                  }
                  onChange={(event): void => {
                    setTurnLimitInput(event.target.value);
                    setTurnLimitError(null);
                  }}
                  onBlur={saveTurnLimitInput}
                  onKeyDown={(event): void => {
                    if (event.key === 'Enter') event.currentTarget.blur();
                  }}
                  data-testid="settings-claude-max-turns"
                />
              }
            >
              {turnLimitError && (
                <FieldError
                  id="settings-claude-max-turns-error"
                  announce
                  data-testid="settings-claude-max-turns-error"
                >
                  {turnLimitError}
                </FieldError>
              )}
            </SettingsRow>
          ) : null}
          <ClaudeModsKillSwitch placement="row" />
          {prefs && window.platform === 'darwin' ? (
            <SettingsRow
              dataTestId="settings-claude-native-caffeinate"
              label="Prevent Claude native caffeinate"
              htmlFor="settings-claude-prevent-native-caffeinate"
              description="Stops managed Claude Code terminal and worker sessions from starting their own macOS sleep inhibitor."
              control={
                <ToggleSwitch
                  id="settings-claude-prevent-native-caffeinate"
                  checked={prefs.preventClaudeNativeCaffeinate}
                  label="Prevent Claude native caffeinate"
                  onChange={(next): void => {
                    if (prefs.preventClaudeNativeCaffeinate !== next)
                      commit({ preventClaudeNativeCaffeinate: next });
                  }}
                  dataTestId="settings-claude-prevent-native-caffeinate"
                />
              }
            />
          ) : null}
        </SettingsGroup>
      </SettingsSection>
      {prefs && (claudeTuiChatsEnabled || claudeTuiWorkersEnabled) ? (
        <SettingsSection
          title="Where Claude runs"
          description={
            claudeAuthenticated
              ? RUN_MODE_HELP
              : `${RUN_MODE_HELP} ${TERMINAL_SIGN_IN_REQUIRED}`
          }
          dataTestId="settings-claude-run-modes"
        >
          <SettingsGroup surface="plain">
            {claudeTuiChatsEnabled ? (
              <>
                <InterfaceModeRow
                  label="Worktree chats"
                  description="New worktree chats and chat hooks."
                  testId="settings-claude-default-chat-mode"
                  value={prefs.defaultChatInterfaceMode}
                  signedIn={claudeAuthenticated}
                  onChange={(next): void =>
                    commitInterfaceMode('defaultChatInterfaceMode', next)
                  }
                />
                <InterfaceModeRow
                  label="Standalone chats"
                  testId="settings-claude-default-standalone-chat-mode"
                  value={prefs.defaultStandaloneChatInterfaceMode}
                  signedIn={claudeAuthenticated}
                  onChange={(next): void =>
                    commitInterfaceMode(
                      'defaultStandaloneChatInterfaceMode',
                      next,
                    )
                  }
                />
                <InterfaceModeRow
                  label={`${ORCHESTRATOR_LABEL} chats`}
                  testId="settings-claude-default-app-advisor-chat-mode"
                  value={prefs.defaultAppAdvisorInterfaceMode}
                  signedIn={claudeAuthenticated}
                  onChange={(next): void =>
                    commitInterfaceMode('defaultAppAdvisorInterfaceMode', next)
                  }
                />
              </>
            ) : null}
            {claudeTuiWorkersEnabled ? (
              <>
                <WorkerModeRow
                  label="Background tasks"
                  description="Branch names, commit messages, pull request text and summaries."
                  testId="settings-claude-background-processes-mode"
                  value={prefs.canopyBackgroundProcessesMode}
                  signedIn={claudeAuthenticated}
                  onChange={(next): void =>
                    commitWorkerMode('canopyBackgroundProcessesMode', next)
                  }
                />
                <WorkerModeRow
                  label="Workflow steps"
                  description="Agent prompt steps in workflows."
                  testId="settings-claude-pipelines-mode"
                  value={prefs.pipelinesMode}
                  signedIn={claudeAuthenticated}
                  onChange={(next): void =>
                    commitWorkerMode('pipelinesMode', next)
                  }
                />
                <SettingsRow
                  label="Maximum concurrent workers"
                  htmlFor="settings-claude-worker-concurrency-input"
                  dataTestId="settings-claude-workers-section"
                  description={`Terminal workers that run at once, ${String(WORKER_CONCURRENCY_MIN)} to ${String(WORKER_CONCURRENCY_MAX)}. Others wait for a free slot.`}
                  control={
                    <SettingsTextField
                      id="settings-claude-worker-concurrency-input"
                      type="number"
                      width="compact"
                      min={WORKER_CONCURRENCY_MIN}
                      max={WORKER_CONCURRENCY_MAX}
                      step={1}
                      defaultValue={prefs.workerConcurrencyLimit}
                      key={`worker-concurrency-${String(prefs.workerConcurrencyLimit)}`}
                      onBlur={(event): void => {
                        const parsed = Number.parseInt(event.target.value, 10);
                        if (Number.isFinite(parsed))
                          commitWorkerConcurrency(parsed);
                      }}
                      onKeyDown={(event): void => {
                        if (event.key === 'Enter') event.currentTarget.blur();
                      }}
                      data-testid="settings-claude-worker-concurrency"
                    />
                  }
                />
              </>
            ) : null}
          </SettingsGroup>
        </SettingsSection>
      ) : null}
    </>
  );
}

interface InterfaceModeRowProps {
  readonly label: string;
  /** What the row covers, when its label does not already say. */
  readonly description?: string;
  readonly testId: string;
  readonly value: ChatInterfaceMode;
  readonly signedIn: boolean;
  readonly onChange: (next: ChatInterfaceMode) => void;
}

/** One chat surface's default mode, as a row with a dropdown. */
function InterfaceModeRow({
  label,
  description,
  testId,
  value,
  signedIn,
  onChange,
}: InterfaceModeRowProps): JSX.Element {
  return (
    <SettingsRow
      label={label}
      description={description}
      control={
        <SettingsSelect
          aria-label={label}
          data-testid={testId}
          value={value}
          options={interfaceModeOptions(signedIn).map((option) => ({
            ...option,
            testId: `${testId}-${option.value}`,
          }))}
          onValueChange={onChange}
        />
      }
    />
  );
}

interface WorkerModeRowProps {
  readonly label: string;
  /** What the row covers, when its label does not already say. */
  readonly description?: string;
  readonly testId: string;
  readonly value: WorkerExecutionMode;
  readonly signedIn: boolean;
  readonly onChange: (next: WorkerExecutionMode) => void;
}

/** Where one family of background work runs, as a row with a dropdown. */
function WorkerModeRow({
  label,
  description,
  testId,
  value,
  signedIn,
  onChange,
}: WorkerModeRowProps): JSX.Element {
  return (
    <SettingsRow
      label={label}
      description={description}
      control={
        <SettingsSelect
          aria-label={label}
          data-testid={testId}
          value={value}
          options={workerModeOptions(signedIn).map((option) => ({
            ...option,
            testId: `${testId}-${option.value}`,
          }))}
          onValueChange={onChange}
        />
      }
    />
  );
}
