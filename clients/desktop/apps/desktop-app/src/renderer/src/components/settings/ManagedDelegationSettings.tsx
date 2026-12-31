import type { PreferencesData } from '@canopy/desktop-shared/types';
import { useCallback, useEffect, useRef, useState, type JSX } from 'react';
import {
  normalizeManagedDelegationModelPolicy,
  type ManagedDelegationModelPolicy,
} from '@canopy/protocol/delegation/model-policy';
import {
  ManagedDelegationModelPolicyRow,
  type ManagedDelegationPolicyCatalogState,
} from '@canopy/ui-app/managed-delegation';
import {
  normalizeManagedDelegationMode,
  normalizeManagedDelegationMaxConcurrent,
  normalizeManagedDelegationMaxDepth,
  normalizeManagedDelegationLifetimeLimit,
  managedDelegationLifetimeLimitChoices,
  MAX_MANAGED_DELEGATION_DEPTH,
  MAX_MANAGED_DELEGATION_CONCURRENCY,
  type ManagedDelegationMode,
} from '@canopy/protocol/delegation/discovery';
import {
  SettingsSelect,
  type SettingsSelectOption,
} from '@canopy/ui-shared/components';
import { useCurrentUiStateReporter } from '@/hooks/useCurrentUiStateReporter';
import { resolveClientAppError } from '@canopy/desktop-instrumentation/client';
import { toAppError } from '@canopy/protocol/app-errors';
import { DesktopErrorBanner } from '@/components/shared/DesktopErrorBanner';
import { inlineFailure, type InlineFailure } from '@/lib/inline-app-error';
import {
  emitManagedDelegationPreferenceUpdated,
  subscribeManagedDelegationPreferenceUpdated,
} from '@/lib/managedDelegationPreferenceEvents';
import { SettingsGroup, SettingsRow, SettingsSection } from './SettingsLayout';
import { holdsStoredPreferences } from './stored-preference-reads';

const SAVE_ERROR_MESSAGE = "Couldn't save helper agent settings.";

const MODE_OPTIONS: readonly SettingsSelectOption<ManagedDelegationMode>[] = [
  { value: 'off', label: 'Off' },
  { value: 'explicit-only', label: 'Only when requested' },
  { value: 'proactive', label: 'When useful' },
];

const CONCURRENCY_OPTIONS: readonly SettingsSelectOption[] = Array.from(
  { length: MAX_MANAGED_DELEGATION_CONCURRENCY },
  (_, i) => ({ value: String(i + 1), label: String(i + 1) }),
);

const DEPTH_OPTIONS: readonly SettingsSelectOption[] = Array.from(
  { length: MAX_MANAGED_DELEGATION_DEPTH },
  (_, i) => ({
    value: String(i + 1),
    label: i === 0 ? '1 (no, only the main agent)' : String(i + 1),
  }),
);

interface ManagedDelegationSettingsProps {
  initialMode: ManagedDelegationMode;
  initialRevocationIncomplete?: boolean;
  initialMaxConcurrent?: number;
  initialMaxDepth?: number;
  initialLifetimeLimit?: number;
  initialModelPolicy?: ManagedDelegationModelPolicy;
  /**
   * Counts the page's reads of the values above. A new read replaces what the
   * section holds, as mounting it again did.
   */
  initialRead?: number;
}

/** Host-neutral policy choices; model/runtime discovery belongs to the parent tool. */
export function ManagedDelegationSettings({
  initialMode,
  initialMaxConcurrent,
  initialMaxDepth,
  initialLifetimeLimit,
  initialModelPolicy,
  initialRevocationIncomplete = false,
  initialRead,
}: ManagedDelegationSettingsProps): JSX.Element {
  const [modelPolicy, setModelPolicy] = useState(() =>
    normalizeManagedDelegationModelPolicy(initialModelPolicy),
  );
  const [catalog, setCatalog] = useState<ManagedDelegationPolicyCatalogState>({
    status: 'loading',
  });
  const catalogRead = useRef({ version: 0 });
  const loadCatalog = useCallback((showLoading = true): void => {
    const reads = catalogRead.current;
    const read = ++reads.version;
    if (showLoading) setCatalog({ status: 'loading' });
    window.api.managedDelegation.getModelPolicyCatalog().then(
      (result) => {
        if (read !== reads.version) return;
        setCatalog(
          result.ok
            ? { status: 'ready', catalog: result.catalog }
            : { status: 'error', error: result.error },
        );
      },
      () => {
        if (read !== reads.version) return;
        setCatalog({
          status: 'error',
          error: "Couldn't load the model catalog.",
        });
      },
    );
  }, []);
  useEffect(() => {
    const reads = catalogRead.current;
    const unsubscribe = window.api.onModelRegistryUpdated(() =>
      loadCatalog(false),
    );
    loadCatalog();
    return (): void => {
      unsubscribe();
      reads.version++;
    };
  }, [loadCatalog]);
  const [mode, setMode] = useState(initialMode);
  const [maxConcurrent, setMaxConcurrent] = useState(
    normalizeManagedDelegationMaxConcurrent(initialMaxConcurrent),
  );
  const [saving, setSaving] = useState(false);
  const [maxDepth, setMaxDepth] = useState(
    normalizeManagedDelegationMaxDepth(initialMaxDepth),
  );
  const [error, setError] = useState<InlineFailure | null>(null);
  const [lifetimeLimit, setLifetimeLimit] = useState(
    normalizeManagedDelegationLifetimeLimit(initialLifetimeLimit),
  );
  const lifetimeLimitChoices = managedDelegationLifetimeLimitChoices();
  const [revocationIncomplete, setRevocationIncomplete] = useState(
    initialRevocationIncomplete,
  );
  // Settings keeps this page while another is shown, and the page reads the
  // preferences again when it comes back: nothing here heard a broadcast
  // meanwhile, so that read replaces the values held here.
  const [adoptedRead, setAdoptedRead] = useState(initialRead);
  if (adoptedRead !== initialRead) {
    setAdoptedRead(initialRead);
    setMode(initialMode);
    setMaxConcurrent(
      normalizeManagedDelegationMaxConcurrent(initialMaxConcurrent),
    );
    setMaxDepth(normalizeManagedDelegationMaxDepth(initialMaxDepth));
    setLifetimeLimit(
      normalizeManagedDelegationLifetimeLimit(initialLifetimeLimit),
    );
    setModelPolicy(normalizeManagedDelegationModelPolicy(initialModelPolicy));
    setRevocationIncomplete(initialRevocationIncomplete);
  }
  const windows = window.platform === 'win32';
  const supported =
    window.platform === 'darwin' || window.platform === 'linux' || windows;

  useEffect(() => {
    const unsubscribePreferenceUpdate =
      subscribeManagedDelegationPreferenceUpdated((update) => {
        setMode(update.mode);
        if (update.maxDepth !== undefined) setMaxDepth(update.maxDepth);
        if (update.maxConcurrent !== undefined)
          setMaxConcurrent(update.maxConcurrent);
        if (update.lifetimeLimit !== undefined)
          setLifetimeLimit(update.lifetimeLimit);
        setRevocationIncomplete(update.revocationIncomplete);
      });
    const unsubscribePreferencesSync =
      typeof window.api.onPreferencesSynced === 'function'
        ? window.api.onPreferencesSynced((preferences) => {
            // The model policy is saved whole, built on the one held here,
            // so stand-ins never replace it.
            if (!holdsStoredPreferences(preferences)) return;
            if (preferences.managedDelegationLifetimeLimit !== undefined)
              setLifetimeLimit(
                normalizeManagedDelegationLifetimeLimit(
                  preferences.managedDelegationLifetimeLimit,
                ),
              );
            if (preferences.managedDelegationMaxDepth !== undefined)
              setMaxDepth(
                normalizeManagedDelegationMaxDepth(
                  preferences.managedDelegationMaxDepth,
                ),
              );
            if (preferences.managedDelegationMaxConcurrent !== undefined)
              setMaxConcurrent(
                normalizeManagedDelegationMaxConcurrent(
                  preferences.managedDelegationMaxConcurrent,
                ),
              );
            if (preferences.managedDelegationMode !== undefined) {
              setMode(preferences.managedDelegationMode);
            }
            if ('managedDelegationModelPolicy' in preferences)
              setModelPolicy(
                normalizeManagedDelegationModelPolicy(
                  preferences.managedDelegationModelPolicy,
                ),
              );
            if (
              preferences.__managedDelegationRevocationIncomplete !== undefined
            ) {
              setRevocationIncomplete(
                preferences.__managedDelegationRevocationIncomplete,
              );
            }
          })
        : undefined;
    return (): void => {
      unsubscribePreferenceUpdate();
      unsubscribePreferencesSync?.();
    };
  }, []);

  useCurrentUiStateReporter('settings.managedDelegation', {
    loaded: true,
    mode,
    maxDepth,
    lifetimeLimit,
    revocationIncomplete,
    allowedModels: modelPolicy?.mode ?? 'all',
  });

  async function save(
    patch: Partial<
      Pick<
        PreferencesData,
        | 'managedDelegationMode'
        | 'managedDelegationMaxConcurrent'
        | 'managedDelegationMaxDepth'
        | 'managedDelegationLifetimeLimit'
        | 'managedDelegationModelPolicy'
      >
    >,
  ): Promise<void> {
    setSaving(true);
    setError(null);
    try {
      const saved = await window.api.savePreferences(patch);
      // A reply that holds stand-ins confirms nothing was stored.
      if (!holdsStoredPreferences(saved)) {
        setError({ error: SAVE_ERROR_MESSAGE });
        return;
      }
      const nextLifetimeLimit = normalizeManagedDelegationLifetimeLimit(
        saved.managedDelegationLifetimeLimit,
      );
      setLifetimeLimit(nextLifetimeLimit);
      const nextMaxDepth = normalizeManagedDelegationMaxDepth(
        saved.managedDelegationMaxDepth,
      );
      setMaxDepth(nextMaxDepth);
      const nextMaxConcurrent = normalizeManagedDelegationMaxConcurrent(
        saved.managedDelegationMaxConcurrent,
      );
      setMaxConcurrent(nextMaxConcurrent);
      setMode(saved.managedDelegationMode ?? 'off');
      setModelPolicy(
        normalizeManagedDelegationModelPolicy(
          saved.managedDelegationModelPolicy,
        ),
      );
      setRevocationIncomplete(
        saved.__managedDelegationRevocationIncomplete === true,
      );
      emitManagedDelegationPreferenceUpdated({
        mode: saved.managedDelegationMode ?? 'off',
        maxConcurrent: nextMaxConcurrent,
        maxDepth: nextMaxDepth,
        lifetimeLimit: nextLifetimeLimit,
        revocationIncomplete:
          saved.__managedDelegationRevocationIncomplete === true,
      });
    } catch (caught) {
      const appError = toAppError(resolveClientAppError(caught));
      if (appError) setError(inlineFailure(appError, SAVE_ERROR_MESSAGE));
    } finally {
      setSaving(false);
    }
  }
  const delegating = mode !== 'off';
  return (
    <SettingsSection
      title="Helper agents"
      dataTestId="managed-delegation-settings"
    >
      <DesktopErrorBanner
        errorSource="settings-managed-delegation-save-error"
        className=""
        error={error?.error}
        {...(error?.details === undefined ? {} : { details: error.details })}
        onDismiss={(): void => setError(null)}
        testId="settings-managed-delegation-save-error"
      />
      <DesktopErrorBanner
        errorSource="settings-managed-delegation-revocation-incomplete"
        className=""
        error={
          error === null && revocationIncomplete
            ? "Helper agents are off, but some couldn't be stopped."
            : null
        }
        onRetry={(): void => {
          void save({ managedDelegationMode: 'off' });
        }}
        retrying={saving}
        testId="settings-managed-delegation-revocation-incomplete"
      />
      <SettingsGroup>
        <SettingsRow
          label="Use helper agents"
          htmlFor="managed-delegation-mode"
          description={
            supported ? (
              <>
                Lets the agent hand parts of a task to helper agents that work
                alongside it. Applies to new turns in Code worktree chats.
                {windows && (
                  <>
                    {' '}
                    <span data-testid="settings-managed-delegation-windows-codex">
                      On Windows, Codex tasks run without the Codex sandbox and
                      follow the chat&apos;s approval settings.
                    </span>
                  </>
                )}
              </>
            ) : (
              'Helper agents are available on macOS, Windows, and Linux.'
            )
          }
          control={
            <SettingsSelect
              id="managed-delegation-mode"
              data-testid="settings-managed-delegation-mode"
              options={MODE_OPTIONS}
              value={mode}
              disabled={!supported || saving}
              onValueChange={(next) => {
                void save({
                  managedDelegationMode: normalizeManagedDelegationMode(next),
                });
              }}
            />
          }
        />
        {/* The limits matter only while tasks can be delegated, so they show
            as their own rows under the mode once it is on. */}
        {delegating && (
          <ManagedDelegationModelPolicyRow
            policy={modelPolicy}
            catalog={catalog}
            onRetryCatalog={loadCatalog}
            onChange={(next): void => {
              void save({ managedDelegationModelPolicy: next });
            }}
            disabled={!supported || saving}
            delegationOff={false}
          />
        )}
        {delegating && (
          <SettingsRow
            label="Helpers at once"
            htmlFor="managed-delegation-concurrency"
            description={
              <span data-testid="settings-managed-delegation-concurrency-help">
                How many helpers can work at the same time in one chat. Any
                extra wait their turn.
              </span>
            }
            control={
              <SettingsSelect
                id="managed-delegation-concurrency"
                data-testid="settings-managed-delegation-concurrency"
                options={CONCURRENCY_OPTIONS}
                value={String(maxConcurrent)}
                disabled={!supported || saving}
                onValueChange={(next) => {
                  void save({
                    managedDelegationMaxConcurrent: Number(next),
                  });
                }}
              />
            }
          />
        )}
        {delegating && (
          <SettingsRow
            label="Helpers can hire helpers"
            htmlFor="managed-delegation-depth"
            description="Whether helpers can hand work to helpers of their own, and how many layers deep."
            control={
              <SettingsSelect
                id="managed-delegation-depth"
                data-testid="settings-managed-delegation-depth"
                options={DEPTH_OPTIONS}
                value={String(maxDepth)}
                disabled={!supported || saving}
                onValueChange={(next) => {
                  void save({
                    managedDelegationMaxDepth: Number(next),
                  });
                }}
              />
            }
          />
        )}
        {/* A build that allows one lifetime limit has nothing to choose, so
            the row shows only when there is a choice. */}
        {delegating && lifetimeLimitChoices.length > 1 && (
          <SettingsRow
            label="Lifetime limit"
            htmlFor="managed-delegation-lifetime-limit"
            description={
              <span data-testid="settings-managed-delegation-lifetime-limit-help">
                Helper agents a worktree can start over its lifetime.
              </span>
            }
            control={
              <SettingsSelect
                id="managed-delegation-lifetime-limit"
                data-testid="settings-managed-delegation-lifetime-limit"
                options={lifetimeLimitChoices.map((choice) => ({
                  value: String(choice),
                  label: String(choice),
                }))}
                value={String(lifetimeLimit)}
                disabled={!supported || saving}
                onValueChange={(next) => {
                  void save({
                    managedDelegationLifetimeLimit:
                      normalizeManagedDelegationLifetimeLimit(Number(next)),
                  });
                }}
              />
            }
          />
        )}
      </SettingsGroup>
    </SettingsSection>
  );
}
