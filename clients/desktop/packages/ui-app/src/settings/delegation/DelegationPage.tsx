'use client';

import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type JSX,
} from 'react';
import {
  accountDelegationSettingsSchema,
  CLOUD_DELEGATION_MAX_CONCURRENT,
  CLOUD_DELEGATION_MAX_DEPTH,
  DEFAULT_CLOUD_DELEGATION_MAX_CONCURRENT,
  DEFAULT_CLOUD_DELEGATION_MAX_DEPTH,
  type AccountDelegationSettings,
} from '@canopy/protocol/settings/account-delegation';
import {
  DelayedLoadingPlaceholder,
  ErrorBanner,
  SettingsSelect,
  Skeleton,
  type SettingsSelectOption,
} from '@canopy/ui-shared/components';
import {
  SETTINGS_CARD_ROW_CLASS,
  SettingsCard,
} from '@canopy/ui-shared/components/settings/SettingsCard';
import { useSettingsClient } from '../host';
import { useSettingsErrorCopy } from '../errors';
import type { SettingsFailure } from '../errors';

const ACCOUNT_DELEGATION_ERROR_SCOPE = 'settings.account.delegation';
const ROW_LABEL_CLASS = 'text-s font-medium fg-primary';
const ROW_DESCRIPTION_CLASS = 'text-s text-pretty fg-secondary';

const DEFAULT_SETTINGS: AccountDelegationSettings = {
  maxDepth: DEFAULT_CLOUD_DELEGATION_MAX_DEPTH,
  maxConcurrent: DEFAULT_CLOUD_DELEGATION_MAX_CONCURRENT,
};

const CONCURRENCY_OPTIONS: readonly SettingsSelectOption[] = Array.from(
  { length: CLOUD_DELEGATION_MAX_CONCURRENT },
  (_, index) => ({ value: String(index + 1), label: String(index + 1) }),
);

const DEPTH_OPTIONS: readonly SettingsSelectOption[] = Array.from(
  { length: CLOUD_DELEGATION_MAX_DEPTH },
  (_, index) => ({
    value: String(index + 1),
    label: index === 0 ? '1 (no, only the main agent)' : String(index + 1),
  }),
);

function parseSettings(value: unknown): AccountDelegationSettings {
  const parsed = accountDelegationSettingsSchema.safeParse(value);
  if (!parsed.success) throw new Error('Invalid delegation settings response');
  return {
    maxDepth: parsed.data.maxDepth,
    maxConcurrent: parsed.data.maxConcurrent,
  };
}

const noop = (): void => undefined;

type DelegationField = 'maxDepth' | 'maxConcurrent';

/** `record` without `field`'s entry. */
function withoutField<T>(
  record: Partial<Record<DelegationField, T>>,
  field: DelegationField,
): Partial<Record<DelegationField, T>> {
  const next: Partial<Record<DelegationField, T>> = {};
  if (field !== 'maxDepth' && record.maxDepth !== undefined)
    next.maxDepth = record.maxDepth;
  if (field !== 'maxConcurrent' && record.maxConcurrent !== undefined)
    next.maxConcurrent = record.maxConcurrent;
  return next;
}

/** The Helper agents card: the two limits and their pickers. */
function DelegationCard({
  value,
  onChange,
  error,
  saving,
}: {
  readonly value: AccountDelegationSettings;
  readonly onChange: (field: DelegationField, value: number) => void;
  readonly error: SettingsFailure | null;
  /** The field whose save is running; both pickers wait for it. */
  readonly saving: DelegationField | null;
}): JSX.Element {
  const concurrencyLabelId = useId();
  const depthLabelId = useId();
  return (
    <SettingsCard
      title="Helper agents"
      // Plain words for delegation: what a helper is, why there are limits,
      // and when a change takes effect.
      subtitle="In a cloud chat, the agent can split a big task and hand parts to helper agents that work alongside it. These limits keep that in check. Changes apply the next time a helper starts. Chats that run on your computer have their own setting in the desktop app."
      testId="account-delegation-cloud-chats"
    >
      {error !== null && (
        <ErrorBanner
          errorSource="delegation-card"
          className=""
          error={error.copy}
          details={error.details}
        />
      )}
      <div
        className={SETTINGS_CARD_ROW_CLASS}
        data-testid="settings-delegation-concurrency-row"
      >
        <div className="min-w-0">
          <p id={concurrencyLabelId} className={ROW_LABEL_CLASS}>
            Helpers at once
          </p>
          <p className={ROW_DESCRIPTION_CLASS}>
            How many helpers can work at the same time in one chat. Any extra
            wait their turn.
          </p>
        </div>
        <SettingsSelect
          options={CONCURRENCY_OPTIONS}
          value={String(value.maxConcurrent)}
          onValueChange={(next) =>
            onChange('maxConcurrent', Number.parseInt(next, 10))
          }
          aria-labelledby={concurrencyLabelId}
          disabled={saving !== null}
          busy={saving === 'maxConcurrent'}
          data-testid="settings-delegation-concurrency"
        />
      </div>
      <div
        className={SETTINGS_CARD_ROW_CLASS}
        data-testid="settings-delegation-depth-row"
      >
        <div className="min-w-0">
          <p id={depthLabelId} className={ROW_LABEL_CLASS}>
            Helpers can hire helpers
          </p>
          <p className={ROW_DESCRIPTION_CLASS}>
            Whether helpers can hand work to helpers of their own, and how many
            layers deep that can go.
          </p>
        </div>
        <SettingsSelect
          options={DEPTH_OPTIONS}
          value={String(value.maxDepth)}
          onValueChange={(next) =>
            onChange('maxDepth', Number.parseInt(next, 10))
          }
          aria-labelledby={depthLabelId}
          disabled={saving !== null}
          busy={saving === 'maxDepth'}
          data-testid="settings-delegation-depth"
        />
      </div>
    </SettingsCard>
  );
}

/**
 * The owner's limits for delegates in their cloud chats (CAN-7571), saved on
 * the account for every workspace they own and sent to Core with each new
 * delegate: the Delegation section of Cloud chats. A pick shows while its
 * save runs and goes back if the save fails; the pickers wait while a save
 * runs.
 */
export function DelegationSection(): JSX.Element {
  const client = useSettingsClient();
  const errorCopy = useSettingsErrorCopy(ACCOUNT_DELEGATION_ERROR_SCOPE);
  const [saved, setSaved] = useState<AccountDelegationSettings | null>(null);
  // The pick whose save is running, shown until it settles. One save runs
  // at a time and the pickers wait for it, so no pick is ever queued: each
  // goes out at once under the session it was made in.
  const [saving, setSaving] = useState<{
    readonly field: DelegationField;
    readonly value: number;
  } | null>(null);
  // Each field's last failed save; a failure reverts only its own field.
  const [failures, setFailures] = useState<
    Partial<Record<DelegationField, SettingsFailure>>
  >({});
  const [loadError, setLoadError] = useState<SettingsFailure | null>(null);
  // Bumped by Retry so the load effect runs again.
  const [loadAttempt, setLoadAttempt] = useState(0);
  const mounted = useRef(true);
  // Set at once on a pick, so a second pick in the same frame is ignored.
  const saveRunning = useRef(false);

  useEffect(() => {
    mounted.current = true;
    return (): void => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    let active = true;
    const load = async (): Promise<void> => {
      try {
        const next = parseSettings(
          await client.read('account.settings.delegation.read', {}),
        );
        if (!active) return;
        setSaved(next);
        setLoadError(null);
      } catch (caught: unknown) {
        if (active) setLoadError(errorCopy.loadFailure(caught));
      }
    };
    void load();
    return (): void => {
      active = false;
    };
  }, [client, errorCopy, loadAttempt]);

  const retryLoad = useCallback((): void => {
    setLoadError(null);
    setSaved(null);
    setLoadAttempt((attempt) => attempt + 1);
  }, []);

  const onChange = useCallback(
    (field: DelegationField, value: number): void => {
      if (saveRunning.current) return;
      saveRunning.current = true;
      setSaving({ field, value });
      setFailures((current) => withoutField(current, field));
      const save = async (): Promise<void> => {
        try {
          const next = parseSettings(
            await client.write('account.settings.delegation.update', {
              [field]: value,
            }),
          );
          if (mounted.current) setSaved(next);
        } catch (caught: unknown) {
          if (mounted.current)
            setFailures((current) => ({
              ...current,
              [field]: errorCopy.actionFailure(caught, {
                action: 'save your choice',
              }),
            }));
          // A save whose answer was lost may still have landed: show what
          // the account holds now, not the value from before the pick.
          try {
            const held = parseSettings(
              await client.read('account.settings.delegation.read', {}),
            );
            if (mounted.current) setSaved(held);
          } catch {
            // Unread, the page keeps the last saved values beside the error.
          }
        } finally {
          saveRunning.current = false;
          // Cleared whether or not the page is on screen: a kept page hidden
          // during the save keeps this state and would stay busy when shown again.
          setSaving(null);
        }
      };
      void save();
    },
    [client, errorCopy],
  );

  const shown =
    saved === null
      ? null
      : saving === null
        ? saved
        : { ...saved, [saving.field]: saving.value };
  const failure = failures.maxConcurrent ?? failures.maxDepth ?? null;
  return (
    <div className="flex flex-col gap-6" data-testid="account-delegation-page">
      {loadError !== null ? (
        <ErrorBanner
          errorSource="delegation-page-load"
          error={loadError.copy}
          details={loadError.details}
          onRetry={retryLoad}
        />
      ) : shown === null ? (
        <DelayedLoadingPlaceholder>
          <Skeleton
            loading
            label="Loading helper agent settings"
            testId="settings-skeleton-form"
          >
            <DelegationCard
              value={DEFAULT_SETTINGS}
              onChange={noop}
              error={null}
              saving={null}
            />
          </Skeleton>
        </DelayedLoadingPlaceholder>
      ) : (
        <DelegationCard
          value={shown}
          onChange={onChange}
          error={failure}
          saving={saving?.field ?? null}
        />
      )}
    </div>
  );
}

/**
 * `/account/delegation`, from before Delegation became a section of Cloud
 * chats. Both hosts now open Cloud chats for it; a server still answers its
 * page data for older desktops, so the registry keeps a page for the kind.
 */
// `account.delegation` page data is empty, so the page takes no props (it
// still satisfies the registry's `SettingsPageProps` component type).
export function DelegationPage(): JSX.Element {
  return <DelegationSection />;
}
