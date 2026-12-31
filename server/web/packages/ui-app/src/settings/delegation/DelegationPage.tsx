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

export function DelegationSection(): JSX.Element {
  const client = useSettingsClient();
  const errorCopy = useSettingsErrorCopy(ACCOUNT_DELEGATION_ERROR_SCOPE);
  const [saved, setSaved] = useState<AccountDelegationSettings | null>(null);
  const [saving, setSaving] = useState<{
    readonly field: DelegationField;
    readonly value: number;
  } | null>(null);
  const [failures, setFailures] = useState<
    Partial<Record<DelegationField, SettingsFailure>>
  >({});
  const [loadError, setLoadError] = useState<SettingsFailure | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const mounted = useRef(true);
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
          try {
            const held = parseSettings(
              await client.read('account.settings.delegation.read', {}),
            );
            if (mounted.current) setSaved(held);
          } catch {}
        } finally {
          saveRunning.current = false;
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

export function DelegationPage(): JSX.Element {
  return <DelegationSection />;
}
