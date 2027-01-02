'use client';

import { useId, type JSX } from 'react';
import { SETTINGS_CONTROL_WIDTH_CLASS } from '../primitives/settings-control-width';
import { ToggleSwitch } from '../primitives/ToggleSwitch';
import { DaysInput } from './AutoArchiveSettingsControl';
import { SettingsRowsRow } from './settings/SettingsRows';

export interface OrchestratorRetentionRowsProps {
  readonly retentionDays: number;
  readonly onRetentionDaysChange: (days: number) => void;
  readonly maxDays: number;
  readonly fallbackRetentionDays: number;
  readonly autoArchiveEnabled: boolean;
  readonly autoArchiveDays: number;
  readonly fallbackAutoArchiveDays: number;
  readonly onAutoArchiveEnabledChange: (enabled: boolean) => void;
  readonly onAutoArchiveDaysChange: (days: number) => void;
  readonly loading?: boolean;
  readonly testIdPrefix: string;
}

const DAYS_CLASS = `${SETTINGS_CONTROL_WIDTH_CLASS.wide} max-w-full`;

export function OrchestratorRetentionRows({
  retentionDays,
  onRetentionDaysChange,
  maxDays,
  fallbackRetentionDays,
  autoArchiveEnabled,
  autoArchiveDays,
  fallbackAutoArchiveDays,
  onAutoArchiveEnabledChange,
  onAutoArchiveDaysChange,
  loading = false,
  testIdPrefix,
}: OrchestratorRetentionRowsProps): JSX.Element {
  const id = useId();
  const settingsTestId = `${testIdPrefix}-settings`;
  return (
    <>
      <SettingsRowsRow
        label="Keep deleted chats for"
        htmlFor={`${id}-retention`}
        controlLoading={loading}
        control={
          <div className={DAYS_CLASS}>
            <DaysInput
              id={`${id}-retention`}
              trailing="days"
              value={retentionDays}
              maxDays={maxDays}
              fallbackDays={fallbackRetentionDays}
              onDaysChange={onRetentionDaysChange}
              data-testid={`${settingsTestId}-retention-days`}
            />
          </div>
        }
      />
      <SettingsRowsRow
        label="Delete idle chats"
        htmlFor={`${id}-idle`}
        controlLoading={loading}
        control={
          <ToggleSwitch
            size="sm"
            id={`${id}-idle`}
            checked={autoArchiveEnabled}
            label="Delete idle chats"
            onChange={onAutoArchiveEnabledChange}
            dataTestId={`${settingsTestId}-auto-archive-toggle`}
          />
        }
      />
      {autoArchiveEnabled && !loading ? (
        <SettingsRowsRow
          label="Delete them after"
          htmlFor={`${id}-idle-days`}
          control={
            <div className={DAYS_CLASS}>
              <DaysInput
                id={`${id}-idle-days`}
                trailing="idle days"
                value={autoArchiveDays}
                maxDays={maxDays}
                fallbackDays={fallbackAutoArchiveDays}
                onDaysChange={onAutoArchiveDaysChange}
                data-testid={`${settingsTestId}-auto-archive-days`}
              />
            </div>
          }
        />
      ) : null}
    </>
  );
}
