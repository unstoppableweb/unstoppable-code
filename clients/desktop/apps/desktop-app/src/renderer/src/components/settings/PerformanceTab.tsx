import { DeviceSettingsSections } from './CanopyTab';
import {
  type JSX,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { toAppError } from '@canopy/protocol/app-errors';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import {
  reportClientAppError,
  resolveClientAppError,
} from '@canopy/desktop-instrumentation/client';
import { isWakeLockSupportedPlatform } from '@canopy/desktop-shared/platform-capabilities';
import type { PreferencesData } from '@canopy/desktop-shared/types';
import { BYTES_PER_GIB } from '@canopy/desktop-shared/constants/preferences';
import {
  ErrorState,
  SettingsButtonRow,
  ToggleSwitch,
} from '@canopy/ui-shared/components';
import { DesktopErrorBanner } from '@/components/shared/DesktopErrorBanner';
import { brandText } from '@/lib/brand';
import { inlineFailure, type InlineFailure } from '@/lib/inline-app-error';
import { emitPreferencesUpdated } from '@/lib/preferences-events';
import { useActivityStore } from '@/stores/activityStore';
import { useChatStore } from '@/stores/chatStore';
import { useFeatureFlagsStore } from '@/stores/featureFlagsStore';
import { useNavigationStore } from '@/stores/navigationStore';
import {
  SettingsGroup,
  SettingsLoading,
  SettingsPage,
  SettingsRow,
  SettingsSection,
  SettingsSubRow,
} from './SettingsLayout';
import { AgentDefaultsRows } from './advanced/AgentDefaultsRows';
import {
  AGENT_IDLE_TIMEOUT_MAX_MINUTES,
  AGENT_IDLE_TIMEOUT_MIN_MINUTES,
  agentIdleTimeoutPatch,
  readAgentIdleTimeoutMinutes,
} from './advanced/agent-idle-timeout';
import { CommittedNumberField } from './advanced/CommittedNumberField';
import {
  DIAGNOSTICS_ROW_TEST_ID,
  DIAGNOSTICS_SCROLL_TARGETS,
} from './advanced/diagnostics-targets';
import { DiagnosticsPage } from './advanced/DiagnosticsPage';
import { McpProxySettingsRows } from './advanced/McpProxyRows';
import { ShellIntegrationRow } from './ShellIntegrationRow';

const PAGE_TITLE = 'Advanced';
const PAGE_TEST_ID = 'settings-tab-performance';
const DIAGNOSTICS_TEST_ID = 'settings-tab-advanced-diagnostics';
const SAVE_ERROR_MESSAGE = "Couldn't save this setting.";
const LOAD_ERROR_MESSAGE = "Couldn't load these settings.";
const MAX_ACTIVE_LIMIT = 100;
/** The memory thresholds, in whole GiB as the fields take them. */
const MIN_MEMORY_THRESHOLD_GIB = 1;
const MAX_MEMORY_THRESHOLD_GIB = 1024;

function bytesToWholeGib(bytes: number): number {
  return Math.max(MIN_MEMORY_THRESHOLD_GIB, Math.round(bytes / BYTES_PER_GIB));
}

/** A dependent on/off setting under its parent row. */
function SwitchSubRow({
  checked,
  label,
  description,
  testId,
  onChange,
}: Omit<SwitchRowProps, 'children'>): JSX.Element {
  const id = useId();
  return (
    <SettingsSubRow
      label={label}
      htmlFor={id}
      description={description}
      control={
        <ToggleSwitch
          id={id}
          checked={checked}
          label={label}
          onChange={onChange}
          dataTestId={testId}
        />
      }
    />
  );
}

interface MemoryThresholdSubRowProps {
  readonly label: string;
  readonly description: string;
  readonly valueBytes: number;
  readonly min: number;
  readonly max: number;
  readonly testId: string;
  readonly onCommit: (bytes: number) => void;
}

/**
 * One memory threshold under the pause switch, in GiB (Hassan and Tommy,
 * 2026-11-30: the redesign had left them at their defaults, so a large
 * machine paused new work it could have run, with no way to raise the
 * limit).
 */
function MemoryThresholdSubRow({
  label,
  description,
  valueBytes,
  min,
  max,
  testId,
  onCommit,
}: MemoryThresholdSubRowProps): JSX.Element {
  const id = useId();
  return (
    <SettingsSubRow
      label={label}
      htmlFor={id}
      description={description}
      control={
        <CommittedNumberField
          id={id}
          value={bytesToWholeGib(valueBytes)}
          min={min}
          max={max}
          data-testid={testId}
          onCommit={(value): void => {
            if (value !== null) onCommit(value * BYTES_PER_GIB);
          }}
        />
      }
    />
  );
}
const MAX_RETENTION_DAYS = 90;

type AdvancedView = 'tab' | 'diagnostics';

function viewForScrollTarget(target: string | undefined): AdvancedView | null {
  if (target === undefined) return null;
  return DIAGNOSTICS_SCROLL_TARGETS.has(target) ? 'diagnostics' : 'tab';
}

/** The nearest scrolling ancestor of the element with this test id. */
function scrollerOf(testId: string): HTMLElement | null {
  const page = document.querySelector(`[data-testid="${testId}"]`);
  for (
    let node = page?.parentElement ?? null;
    node;
    node = node.parentElement
  ) {
    const { overflowY } = window.getComputedStyle(node);
    if (overflowY === 'auto' || overflowY === 'scroll') return node;
  }
  return null;
}

interface SwitchRowProps {
  readonly checked: boolean;
  readonly label: string;
  readonly description: string;
  readonly testId: string;
  readonly onChange: (checked: boolean) => void;
  /** Dependent settings, as sub-rows under the switch. */
  readonly children?: ReactNode;
}

/** One on/off setting: a switch on the row's trailing edge. */
function SwitchRow({
  checked,
  label,
  description,
  testId,
  onChange,
  children,
}: SwitchRowProps): JSX.Element {
  const id = useId();
  return (
    <SettingsRow
      label={label}
      htmlFor={id}
      description={description}
      {...(children === undefined ? {} : { children })}
      control={
        <ToggleSwitch
          id={id}
          checked={checked}
          label={label}
          onChange={onChange}
          dataTestId={testId}
        />
      }
    />
  );
}

interface NumberRowProps {
  readonly label: string;
  readonly description: string;
  readonly value: number | null;
  readonly min: number;
  readonly max: number;
  readonly allowEmpty?: boolean;
  readonly testId: string;
  readonly onCommit: (value: number | null) => void;
}

/** A whole-number setting in the short field, saved when the field is left. */
function NumberRow({
  label,
  description,
  value,
  min,
  max,
  allowEmpty,
  testId,
  onCommit,
}: NumberRowProps): JSX.Element {
  const id = useId();
  return (
    <SettingsRow
      label={label}
      htmlFor={id}
      description={description}
      control={
        <CommittedNumberField
          id={id}
          value={value}
          min={min}
          max={max}
          allowEmpty={allowEmpty}
          data-testid={testId}
          onCommit={onCommit}
        />
      }
    />
  );
}

/**
 * Settings › Advanced (redesign 2026-11-23): how much work runs at once and
 * how the app behaves on this computer, then one Diagnostics row that opens
 * the status and debugging tools. Every change saves at once.
 *
 * Merged here: the two "Limit active…" switches and their maximums (an empty
 * field is no limit), the Claude and Codex idle timeouts (one value), and the
 * memory guard's switch (its thresholds and idle-timeout bypass use their
 * defaults; the thresholds and the bypass came back as sub-rows on
 * 2026-11-30, since every setting the old Performance tab had must stay
 * available). Moved here: shell integration and log retention from General,
 * RTK from Models. Agent and MCP settings whose planned homes do not exist
 * yet wait in their own sections below.
 */
export function PerformanceTab(): JSX.Element {
  const [prefs, setPrefs] = useState<PreferencesData | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [saveError, setSaveError] = useState<InlineFailure | null>(null);
  // Main turns memory diagnostics on only when the save commits, so a report
  // requested before then would be refused as disabled.
  const [pendingMemoryDiagnosticsSaves, setPendingMemoryDiagnosticsSaves] =
    useState(0);
  const cursorHarnessEnabled = useFeatureFlagsStore((state) =>
    state.isEnabled(CLIENT_FEATURE_FLAGS.canopyDesktopCursorHarness.key),
  );
  const setWorktreeSummaryEnabled = useActivityStore(
    (state) => state.setWorktreeSummaryEnabled,
  );
  const scrollTarget = useNavigationStore(
    (state) => state.settingsScrollTarget,
  );
  const [view, setView] = useState<AdvancedView>(
    () => viewForScrollTarget(scrollTarget) ?? 'tab',
  );
  // A search or deep link to a control opens the view that holds it.
  useEffect(() => {
    const next = viewForScrollTarget(scrollTarget);
    if (next !== null) setView(next);
  }, [scrollTarget]);
  // Each view opens at its top: the Diagnostics row sits at the bottom of a
  // long page, and the views share the Settings scroller.
  const firstView = useRef(true);
  useLayoutEffect(() => {
    if (firstView.current) {
      firstView.current = false;
      return;
    }
    const scroller = scrollerOf(
      view === 'diagnostics' ? DIAGNOSTICS_TEST_ID : PAGE_TEST_ID,
    );
    if (scroller) scroller.scrollTop = 0;
  }, [view]);

  const load = useCallback((): void => {
    setLoadFailed(false);
    void window.api
      .loadPreferences()
      .then((loaded) => {
        setPrefs(loaded);
      })
      .catch((error: unknown) => {
        reportClientAppError(error);
        setLoadFailed(true);
      });
  }, []);

  useEffect(load, [load]);
  useEffect(
    () =>
      window.api.onPreferencesSynced((synced) => {
        setPrefs(synced);
      }),
    [],
  );

  const save = useCallback(
    (
      patch: Partial<PreferencesData>,
      onSaved?: (saved: PreferencesData) => void,
      onFailed?: () => void,
    ): Promise<void> => {
      setPrefs((current) => (current ? { ...current, ...patch } : current));
      setSaveError(null);
      return window.api
        .savePreferences(patch)
        .then((saved) => {
          setPrefs(saved);
          onSaved?.(saved);
        })
        .catch((error: unknown) => {
          const appError = toAppError(resolveClientAppError(error));
          if (appError)
            setSaveError(inlineFailure(appError, SAVE_ERROR_MESSAGE));
          onFailed?.();
          load();
        });
    },
    [load],
  );

  const handleAgentDefaultsChange = (patch: Partial<PreferencesData>): void => {
    if (patch.worktreeSummaryEnabled !== undefined) {
      setWorktreeSummaryEnabled(patch.worktreeSummaryEnabled);
    }
    const deferredToolsChanged =
      patch.deferredToolsWorktreeChatsEnabled !== undefined ||
      patch.deferredToolsStandaloneChatsEnabled !== undefined ||
      patch.deferredToolsAppAdvisorEnabled !== undefined ||
      patch.deferredToolsPipelineAssistantEnabled !== undefined;
    if (deferredToolsChanged && prefs) {
      useChatStore
        .getState()
        .applyDeferredToolsDefaults({ ...prefs, ...patch });
    }
    const applyToStores = (applied: PreferencesData): void => {
      if (patch.worktreeSummaryEnabled !== undefined) {
        setWorktreeSummaryEnabled(applied.worktreeSummaryEnabled);
      }
      if (deferredToolsChanged) {
        useChatStore.getState().applyDeferredToolsDefaults(applied);
      }
    };
    const previous = prefs;
    void save(patch, applyToStores, (): void => {
      if (previous) applyToStores(previous);
    });
  };

  const handleMemoryDiagnosticsChange = (enabled: boolean): void => {
    setPendingMemoryDiagnosticsSaves((count) => count + 1);
    void save(
      { memoryDiagnosticsEnabled: enabled },
      emitPreferencesUpdated,
    ).finally(() => {
      setPendingMemoryDiagnosticsSaves((count) => count - 1);
    });
  };

  if (loadFailed && !prefs) {
    return (
      <SettingsPage title={PAGE_TITLE} dataTestId={PAGE_TEST_ID}>
        <ErrorState
          message={LOAD_ERROR_MESSAGE}
          onRetry={load}
          testId="settings-advanced-load-error"
        />
      </SettingsPage>
    );
  }

  if (!prefs) {
    return (
      <SettingsPage title={PAGE_TITLE} dataTestId={PAGE_TEST_ID}>
        <SettingsLoading rows={4} />
      </SettingsPage>
    );
  }

  const saveErrorBanner = (
    // Last, so a failed save never shifts the control just used.
    <DesktopErrorBanner
      errorSource="settings-advanced-save-error"
      className=""
      error={saveError?.error}
      {...(saveError?.details === undefined
        ? {}
        : { details: saveError.details })}
      testId="settings-advanced-save-error"
    />
  );

  if (view === 'diagnostics') {
    return (
      <DiagnosticsPage
        memoryDiagnosticsEnabled={prefs.memoryDiagnosticsEnabled}
        memoryDiagnosticsSaving={pendingMemoryDiagnosticsSaves > 0}
        onMemoryDiagnosticsChange={handleMemoryDiagnosticsChange}
        onBack={(): void => setView('tab')}
      >
        {saveErrorBanner}
      </DiagnosticsPage>
    );
  }

  return (
    <SettingsPage title={PAGE_TITLE} dataTestId={PAGE_TEST_ID}>
      <DeviceSettingsSections />
      <SettingsSection title="Limits">
        <SettingsGroup>
          <NumberRow
            label="Maximum active chat turns"
            description="Leave empty for no limit."
            value={prefs.maxActiveChatTurns}
            min={1}
            max={MAX_ACTIVE_LIMIT}
            allowEmpty
            testId="settings-max-active-chat-turns"
            onCommit={(value): void => {
              void save({ maxActiveChatTurns: value });
            }}
          />
          <NumberRow
            label="Maximum active workflow runs"
            description="Leave empty for no limit."
            value={prefs.maxActivePipelineExecutions}
            min={1}
            max={MAX_ACTIVE_LIMIT}
            allowEmpty
            testId="settings-max-active-pipelines"
            onCommit={(value): void => {
              void save({ maxActivePipelineExecutions: value });
            }}
          />
          <NumberRow
            label="Stop idle agent processes after"
            description="Minutes. A chat resumes on your next message."
            value={readAgentIdleTimeoutMinutes(prefs)}
            min={AGENT_IDLE_TIMEOUT_MIN_MINUTES}
            max={AGENT_IDLE_TIMEOUT_MAX_MINUTES}
            testId="settings-agent-idle-timeout"
            onCommit={(value): void => {
              if (value !== null) void save(agentIdleTimeoutPatch(value));
            }}
          />
          <SwitchRow
            checked={prefs.memoryPressureGuardEnabled}
            label="Pause new work when memory is low"
            description="Stop new chat turns and workflow runs from starting until memory frees up."
            testId="settings-memory-pressure-guard-enabled"
            onChange={(next): void => {
              void save({ memoryPressureGuardEnabled: next });
            }}
          >
            {/* The thresholds apply whether or not new work pauses: the
                warning and the resource monitor use them too. The warning
                stays at least 1 GiB under the pause point. */}
            <MemoryThresholdSubRow
              label="Warn at"
              description="GiB of memory in use."
              valueBytes={prefs.memoryPressureWarningThresholdBytes}
              min={MIN_MEMORY_THRESHOLD_GIB}
              max={
                bytesToWholeGib(prefs.memoryPressureCriticalThresholdBytes) - 1
              }
              testId="settings-memory-pressure-warning-gib"
              onCommit={(bytes): void => {
                void save({ memoryPressureWarningThresholdBytes: bytes });
              }}
            />
            <MemoryThresholdSubRow
              label="Pause at"
              description="GiB of memory in use."
              valueBytes={prefs.memoryPressureCriticalThresholdBytes}
              min={
                bytesToWholeGib(prefs.memoryPressureWarningThresholdBytes) + 1
              }
              max={MAX_MEMORY_THRESHOLD_GIB}
              testId="settings-memory-pressure-critical-gib"
              onCommit={(bytes): void => {
                void save({ memoryPressureCriticalThresholdBytes: bytes });
              }}
            />
            <SwitchSubRow
              checked={
                prefs.bypassCodexAppServerIdleTimeoutUnderCriticalPressure
              }
              label="Close idle Codex servers early at the pause point"
              description="Frees memory sooner instead of waiting for the idle timeout."
              testId="settings-bypass-codex-idle-timeout-under-critical-pressure"
              onChange={(next): void => {
                void save({
                  bypassCodexAppServerIdleTimeoutUnderCriticalPressure: next,
                });
              }}
            />
          </SwitchRow>
        </SettingsGroup>
      </SettingsSection>

      <SettingsSection title="System">
        <SettingsGroup>
          {isWakeLockSupportedPlatform(window.platform) && (
            <SwitchRow
              checked={prefs.keepSystemAwakeWhileAgentsActive}
              label="Keep system awake while agents are running"
              description={`Prevents idle sleep while ${brandText.appName} has active chat turns or workflow runs.`}
              testId="settings-keep-system-awake"
              onChange={(next): void => {
                void save({ keepSystemAwakeWhileAgentsActive: next });
              }}
            />
          )}
          <ShellIntegrationRow />
          <SwitchRow
            checked={prefs.showDiagnosticsPill}
            label="Resource monitor in the sidebar"
            description="Live CPU and memory usage, directly above Settings."
            testId="settings-show-diagnostics-pill"
            onChange={(next): void => {
              void save({ showDiagnosticsPill: next }, emitPreferencesUpdated);
            }}
          />
          <SwitchRow
            checked={prefs.rtkEnabled}
            // RTK is the bundled helper that does the rewriting; the row
            // names what the person gets from it.
            label="Shorter command output"
            description={
              cursorHarnessEnabled
                ? 'Rewrites shell commands in Claude and Cursor chats so they print less, which saves tokens.'
                : 'Rewrites shell commands in Claude chats so they print less, which saves tokens.'
            }
            testId="settings-rtk-enabled"
            onChange={(next): void => {
              void save({ rtkEnabled: next });
            }}
          />
          <NumberRow
            label="Keep activity logs for"
            description="Days. Covers audit files and usage summaries."
            value={prefs.auditRetentionDays}
            min={1}
            max={MAX_RETENTION_DAYS}
            testId="settings-audit-retention-days"
            onCommit={(value): void => {
              if (value !== null) void save({ auditRetentionDays: value });
            }}
          />
          <SettingsButtonRow
            trailing="open"
            label="Diagnostics"
            description="Versions, memory reports and background queues."
            data-testid={DIAGNOSTICS_ROW_TEST_ID}
            onClick={(): void => setView('diagnostics')}
          />
        </SettingsGroup>
      </SettingsSection>

      <SettingsSection title="Agents">
        <SettingsGroup>
          <AgentDefaultsRows
            preferences={prefs}
            onChange={handleAgentDefaultsChange}
          />
        </SettingsGroup>
      </SettingsSection>

      <SettingsSection title="MCP servers">
        <SettingsGroup>
          <McpProxySettingsRows
            authHandler={prefs.mcpHttpAuthDefaultHandler}
            port={prefs.mcpProxyPort}
            onAuthHandlerChange={(handler): void => {
              void save({ mcpHttpAuthDefaultHandler: handler });
            }}
          />
        </SettingsGroup>
      </SettingsSection>

      {saveErrorBanner}
    </SettingsPage>
  );
}
