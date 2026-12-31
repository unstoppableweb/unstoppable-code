import {
  useCodexSpeedCapabilities,
  useCodexSpeedRouteCatalog,
} from '@/hooks/useCodexSpeedCapabilities';
import { codexSpeedConnectionStates } from '@/hooks/useCodexSpeedControl';
import { useCodexSpeedRoute } from '@/hooks/useCodexSpeedRoute';
import { useChatStore } from '@/stores/chatStore';
import {
  reportClientAppError,
  resolveClientAppError,
} from '@canopy/desktop-instrumentation/client';
import { toAppError } from '@canopy/protocol/app-errors';
import { DesktopErrorBanner } from '@/components/shared/DesktopErrorBanner';
import { inlineFailure, type InlineFailure } from '@/lib/inline-app-error';
import {
  type CodexSpeed,
  DEFAULT_CODEX_SPEED,
  codexSpeedFastMode,
  readCodexSpeedRecord,
  withCodexSpeed,
} from '@canopy/execution-engine/lib/codex-speed';
import {
  CODEX_LONG_CONTEXT_THRESHOLD,
  type CodexContextWindowSetting,
} from '@canopy/execution-engine/lib/codex-context-window';
import { ORCHESTRATOR_LABEL } from '@canopy/protocol';
import type { PreferencesData } from '@canopy/desktop-shared/types';
import type { ReadCodexSpeedRouteRequest } from '@canopy/execution-engine/types/codex-speed-capabilities';
import { type JSX, useCallback, useEffect, useMemo, useState } from 'react';
import {
  CODEX_SPEED_CHOICES,
  CODEX_SPEED_HELP_URL,
  CODEX_SPEED_LABELS,
  CODEX_SPEED_USAGE_HELP,
} from '@canopy/ui-shared';
import {
  Button,
  Notice,
  NoticeButton,
  SettingsSelect,
  ToggleSwitch,
  FieldError,
} from '@canopy/ui-shared/components';
import { buildSubagentsPatch, subagentsEnabled } from './codexTabHelpers';
import {
  SettingsGroup,
  SettingsRow,
  SettingsSection,
  SettingsTextField,
} from './SettingsLayout';
import { holdsStoredPreferences } from './stored-preference-reads';

const SAVE_FAILED = "Couldn't save Codex settings.";

/** The saved Codex default speed: exact speed, then the legacy booleans. */
function readDefaultSpeed(prefs: PreferencesData): CodexSpeed {
  return (
    readCodexSpeedRecord(
      prefs.providerModelConfigDefaults?.codex,
      prefs.codexFastModeDefaultEnabled,
    ) ?? DEFAULT_CODEX_SPEED
  );
}

function isCodexSpeed(value: string): value is CodexSpeed {
  return CODEX_SPEED_CHOICES.some((choice) => choice === value);
}

interface CodexDefaultSpeedRowProps {
  readonly speed: CodexSpeed;
  readonly onChange: (speed: CodexSpeed) => void;
}

/**
 * The speed new Codex chats request. Every speed stays listed; Ultra fast
 * can be chosen only when the scoped `defaults` route projection is native
 * and a model on that connection offers it. A speed that can't be chosen
 * says why under the row, with Check again, and a saved choice stays shown
 * until the user changes it.
 */
function CodexDefaultSpeedRow({
  speed,
  onChange,
}: CodexDefaultSpeedRowProps): JSX.Element {
  const capabilities = useCodexSpeedCapabilities({ enabled: true });
  const candidate =
    capabilities.catalog?.models.find((model) =>
      model.tiers?.includes('ultrafast'),
    ) ?? capabilities.catalog?.models[0];
  const request = useMemo<ReadCodexSpeedRouteRequest>(
    () => ({
      context: { kind: 'defaults' },
      model: candidate?.model ?? null,
      modelSelection: 'explicit',
    }),
    [candidate?.model],
  );
  // The host's scoped projection of the default route; never the catalog.
  const route = useCodexSpeedRoute({ request });
  useCodexSpeedRouteCatalog(true, route.route?.routeProfile);
  const status = route.status === 'loading' ? 'loading' : capabilities.status;
  const states = codexSpeedConnectionStates(
    capabilities.catalog,
    status,
    route.route?.routeProfile,
  );
  const refreshing =
    status === 'loading' || capabilities.refreshing || route.refreshing;
  const refresh = async (): Promise<void> => {
    await Promise.all([capabilities.refresh(), route.refresh()]);
  };
  const unavailable = CODEX_SPEED_CHOICES.filter(
    (choice) => !states[choice].selectable && states[choice].shortReason,
  );
  return (
    <SettingsRow
      label="Default speed"
      dataTestId="settings-codex-speed-row"
      description={
        <>
          The speed new Codex chats request. {CODEX_SPEED_USAGE_HELP}{' '}
          <Button
            data-testid="settings-codex-speed-help"
            onClick={(): void => {
              void window.api.browser.openExternal({
                url: CODEX_SPEED_HELP_URL,
              });
            }}
            variant="link"
            data-settings-control="link"
          >
            Learn more
          </Button>
        </>
      }
      control={
        <SettingsSelect
          aria-label="Default speed"
          data-testid="settings-codex-fast-mode-default"
          value={speed}
          options={CODEX_SPEED_CHOICES.map((choice) => ({
            value: choice,
            label: CODEX_SPEED_LABELS[choice],
            disabled: !states[choice].selectable,
            testId: `settings-codex-speed-default-${choice}`,
          }))}
          onValueChange={(next): void => {
            if (isCodexSpeed(next)) onChange(next);
          }}
        />
      }
    >
      {unavailable.length > 0 ? (
        <p
          className="text-xs text-pretty fg-secondary"
          data-testid="settings-codex-speed-availability"
        >
          {unavailable
            .map(
              (choice) =>
                `${CODEX_SPEED_LABELS[choice]}: ${states[choice].shortReason ?? ''}.`,
            )
            .join(' ')}{' '}
          <Button
            data-testid="settings-codex-speed-refresh"
            disabled={refreshing}
            onClick={(): void => {
              void refresh();
            }}
            variant="link"
            data-settings-control="link"
          >
            {refreshing ? 'Checking' : 'Check again'}
          </Button>
        </p>
      ) : null}
    </SettingsRow>
  );
}

type DefaultContextWindow = Exclude<CodexContextWindowSetting, number>;

/** The saved default, as one of the three presets Settings offers. */
function readDefaultContextWindow(
  prefs: PreferencesData,
): DefaultContextWindow {
  const saved = prefs.providerModelConfigDefaults?.codex?.contextWindow;
  return typeof saved === 'string' ? saved : 'model-default';
}

const CONTEXT_WINDOW_THRESHOLD_LABEL = `${String(
  CODEX_LONG_CONTEXT_THRESHOLD / 1000,
)}k`;

const DEFAULT_CONTEXT_WINDOW_CHOICES: readonly {
  readonly value: DefaultContextWindow;
  readonly label: string;
}[] = [
  { value: 'model-default', label: 'Model default' },
  {
    value: 'standard-pricing',
    label: `Up to ${CONTEXT_WINDOW_THRESHOLD_LABEL}`,
  },
  { value: 'maximum', label: 'Maximum' },
];

function isDefaultContextWindow(value: string): value is DefaultContextWindow {
  return DEFAULT_CONTEXT_WINDOW_CHOICES.some(
    (choice) => choice.value === value,
  );
}

/**
 * The Codex-wide context window for chats. Presets rather than a number:
 * the same number means different things on different models. Delegated
 * agents and pipeline steps always use each model's own window.
 */
function CodexDefaultContextWindowRow({
  value,
  onChange,
}: {
  readonly value: DefaultContextWindow;
  readonly onChange: (value: DefaultContextWindow) => void;
}): JSX.Element {
  const capabilities = useCodexSpeedCapabilities({ enabled: true });
  // Models whose own default already passes the long-context threshold.
  const aboveThreshold = (capabilities.catalog?.models ?? [])
    .filter(
      (model) =>
        model.hidden !== true &&
        (model.contextWindow ?? 0) > CODEX_LONG_CONTEXT_THRESHOLD,
    )
    .map((model) => model.displayName ?? model.model);
  const firstAbove = aboveThreshold[0];
  return (
    <SettingsRow
      label="Default context window"
      dataTestId="settings-codex-context-window-row"
      description={`The window new Codex chats use. Above ${CONTEXT_WINDOW_THRESHOLD_LABEL}, each request costs 2× for input and 1.5× for output.`}
      control={
        <SettingsSelect
          aria-label="Default context window"
          data-testid="settings-codex-context-window-default"
          value={value}
          options={DEFAULT_CONTEXT_WINDOW_CHOICES.map((choice) => ({
            value: choice.value,
            label: choice.label,
            testId: `settings-codex-context-window-${choice.value}`,
          }))}
          onValueChange={(next): void => {
            if (isDefaultContextWindow(next)) onChange(next);
          }}
        />
      }
    >
      {value === 'model-default' && firstAbove !== undefined ? (
        <Notice
          intent="attention"
          data-testid="settings-codex-context-window-notice"
          title={
            aboveThreshold.length === 1
              ? `${firstAbove} starts above ${CONTEXT_WINDOW_THRESHOLD_LABEL}`
              : `${aboveThreshold.slice(0, -1).join(', ')} and ${aboveThreshold[aboveThreshold.length - 1] ?? ''} start above ${CONTEXT_WINDOW_THRESHOLD_LABEL}`
          }
          actions={
            <NoticeButton
              variant="secondary"
              onClick={(): void => onChange('standard-pricing')}
            >
              Use up to {CONTEXT_WINDOW_THRESHOLD_LABEL}
            </NoticeButton>
          }
        >
          Long chats on{' '}
          {aboveThreshold.length === 1 ? 'this model' : 'these models'} go past{' '}
          {CONTEXT_WINDOW_THRESHOLD_LABEL} and cost more.
        </Notice>
      ) : null}
    </SettingsRow>
  );
}

interface CodexSubagentLimitRowProps {
  readonly value: number | null;
  readonly disabled: boolean;
  readonly onSave: (value: number | null) => void;
}

function CodexSubagentLimitRow({
  value,
  disabled,
  onSave,
}: CodexSubagentLimitRowProps): JSX.Element {
  const [draft, setDraft] = useState(value === null ? '' : String(value));
  const [invalid, setInvalid] = useState(false);
  useEffect(() => {
    setDraft(value === null ? '' : String(value));
    setInvalid(false);
  }, [value]);
  function commitLimit(): void {
    const next = draft.trim() === '' ? null : Number(draft);
    if (next !== null && (!Number.isSafeInteger(next) || next < 1)) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    if (next !== value) onSave(next);
  }
  return (
    <SettingsRow
      label="Maximum concurrent subagents"
      htmlFor="settings-codex-max-concurrent-subagents"
      dataTestId="settings-codex-max-concurrent-subagents-row"
      description={
        <span id="settings-codex-subagent-limit-help">
          Empty means the Codex default.
        </span>
      }
      control={
        <SettingsTextField
          id="settings-codex-max-concurrent-subagents"
          data-testid="settings-codex-max-concurrent-subagents"
          type="number"
          width="wide"
          min={1}
          step={1}
          placeholder="Codex default"
          value={draft}
          disabled={disabled}
          aria-invalid={invalid}
          aria-describedby="settings-codex-subagent-limit-help"
          onChange={(event): void => {
            setDraft(event.target.value);
            setInvalid(false);
          }}
          onBlur={commitLimit}
          onKeyDown={(event): void => {
            if (event.key === 'Enter') event.currentTarget.blur();
          }}
        />
      }
    >
      {invalid && (
        <FieldError id="settings-codex-subagent-limit-error" announce>
          Enter a whole number of 1 or more, or leave it empty for the Codex
          default.
        </FieldError>
      )}
    </SettingsRow>
  );
}

/**
 * Settings, Providers, Codex's dialog: the defaults new Codex chats start
 * with and subagents, each a plain row on the dialog. The account is on the
 * Providers row that opens this, so it is not repeated.
 */
export function CodexProviderCard(): JSX.Element {
  const [prefs, setPrefs] = useState<PreferencesData | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [saveError, setSaveError] = useState<InlineFailure | null>(null);

  const loadPreferences = useCallback((): void => {
    setLoadError(false);
    setSaveError(null);
    void window.api
      .loadPreferences()
      .then((loaded) => {
        // Stand-ins are no answer: the speed and context window rows save
        // the whole model-config record, built on what was read.
        if (holdsStoredPreferences(loaded)) setPrefs(loaded);
        else setLoadError(true);
      })
      .catch((error: unknown) => {
        reportClientAppError(error);
        // A read that fails once the rows have their values keeps them.
        setLoadError(true);
      });
  }, []);

  useEffect(() => {
    loadPreferences();
  }, [loadPreferences]);

  /**
   * One optimistic save. Model-config defaults also reach the chat store, so
   * the composer's defaults follow at once and roll back with the save.
   */
  const commit = useCallback(
    (patch: Partial<PreferencesData>): void => {
      if (!prefs) return;
      const previous = prefs;
      const nextModelConfig = patch.providerModelConfigDefaults;
      const touchesModelConfig = nextModelConfig !== undefined;
      setPrefs({ ...prefs, ...patch });
      if (nextModelConfig)
        useChatStore.getState().applyModelConfigDefaults(nextModelConfig);
      setSaveError(null);
      const restore = (): void => {
        setPrefs(previous);
        if (touchesModelConfig)
          useChatStore
            .getState()
            .applyModelConfigDefaults(previous.providerModelConfigDefaults);
      };
      void window.api
        .savePreferences(patch)
        .then((normalized) => {
          // A reply that holds stand-ins confirms nothing was stored.
          if (!holdsStoredPreferences(normalized)) {
            restore();
            setSaveError({ error: SAVE_FAILED });
            return;
          }
          setPrefs(normalized);
          if (touchesModelConfig)
            useChatStore
              .getState()
              .applyModelConfigDefaults(normalized.providerModelConfigDefaults);
        })
        .catch((error: unknown) => {
          restore();
          const appError = toAppError(resolveClientAppError(error));
          if (appError) setSaveError(inlineFailure(appError, SAVE_FAILED));
        });
    },
    [prefs],
  );

  const saveDefaultSpeed = (speed: CodexSpeed): void => {
    if (!prefs) return;
    // The exact speed and its derived boolean are written together; main
    // derives the boolean from the record.
    commit({
      providerModelConfigDefaults: {
        ...(prefs.providerModelConfigDefaults ?? {}),
        codex: withCodexSpeed(prefs.providerModelConfigDefaults?.codex, speed),
      },
    });
    setPrefs((current) =>
      current
        ? { ...current, codexFastModeDefaultEnabled: codexSpeedFastMode(speed) }
        : current,
    );
  };

  const saveDefaultContextWindow = (
    contextWindow: DefaultContextWindow,
  ): void => {
    if (!prefs) return;
    commit({
      providerModelConfigDefaults: {
        ...(prefs.providerModelConfigDefaults ?? {}),
        codex: { ...prefs.providerModelConfigDefaults?.codex, contextWindow },
      },
    });
  };

  const subagentsOn = prefs ? subagentsEnabled(prefs) : false;

  return (
    <SettingsSection ariaLabel="Codex" dataTestId="settings-codex-rows">
      <DesktopErrorBanner
        errorSource="settings-codex-save-error"
        className=""
        error={saveError?.error}
        {...(saveError?.details === undefined
          ? {}
          : { details: saveError.details })}
        onDismiss={(): void => setSaveError(null)}
        testId="settings-codex-save-error"
      />
      <SettingsGroup surface="plain">
        {loadError && !prefs ? (
          <SettingsRow
            label="Couldn't load Codex settings."
            dataTestId="settings-codex-load-error"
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
          <>
            <CodexDefaultSpeedRow
              speed={readDefaultSpeed(prefs)}
              onChange={saveDefaultSpeed}
            />
            <CodexDefaultContextWindowRow
              value={readDefaultContextWindow(prefs)}
              onChange={saveDefaultContextWindow}
            />
            <SettingsRow
              label="Subagents"
              htmlFor="settings-codex-subagents"
              dataTestId="settings-codex-subagents-row"
              description={`Let Codex delegate work, which may use more tokens. Applies to Codex chats, ${ORCHESTRATOR_LABEL} chats and workflows from the next turn.`}
              control={
                <ToggleSwitch
                  id="settings-codex-subagents"
                  checked={subagentsOn}
                  label="Subagents"
                  dataTestId="settings-codex-subagents"
                  onChange={(next): void => commit(buildSubagentsPatch(next))}
                />
              }
            />
            <CodexSubagentLimitRow
              value={prefs.codexMaxConcurrentSubagents ?? null}
              disabled={!subagentsOn}
              onSave={(value): void =>
                commit({ codexMaxConcurrentSubagents: value })
              }
            />
          </>
        ) : null}
      </SettingsGroup>
    </SettingsSection>
  );
}
