'use client';

import { useCallback, useEffect, useRef, useState, type JSX } from 'react';
import {
  accountDelegationSettingsSchema,
  type AccountDelegationSettings,
} from '@canopy/protocol/settings/account-delegation';
import {
  DelayedLoadingPlaceholder,
  ErrorBanner,
} from '@canopy/ui-shared/components';
import { useSettingsClient } from '../host';
import { useSettingsErrorCopy } from '../errors';
import type { SettingsFailure } from '../errors';
import { DelegationCard, type DelegationField } from './cloud-chats-card';
import { DelegationSettingsSkeleton } from './delegation-page-skeleton';

const ACCOUNT_DELEGATION_ERROR_SCOPE = 'settings.account.delegation';

function parseSettings(value: unknown): AccountDelegationSettings {
  const parsed = accountDelegationSettingsSchema.safeParse(value);
  if (!parsed.success) throw new Error('Invalid delegation settings response');
  return {
    maxDepth: parsed.data.maxDepth,
    maxConcurrent: parsed.data.maxConcurrent,
  };
}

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
          <DelegationSettingsSkeleton />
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
