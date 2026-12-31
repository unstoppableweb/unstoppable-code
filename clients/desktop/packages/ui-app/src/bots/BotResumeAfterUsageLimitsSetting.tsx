'use client';

import { useId, type JSX } from 'react';
import type { BotsWriteFailureReason } from '@canopy/app-core';
import {
  DelayedLoadingPlaceholder,
  ErrorState,
  FormField,
  Notice,
  Skeleton,
  ToggleSwitch,
} from '@canopy/ui-shared/components';
import { botSettingsFailureCopy } from './BotSettingsDialog';
import { BOT_RESUME_AFTER_USAGE_LIMITS_COPY } from './bots-copy';

export interface BotResumeAfterUsageLimitsSettingProps {
  readonly value: boolean | null;
  readonly saving: boolean;
  readonly failure: BotsWriteFailureReason | null;
  readonly loadFailed: boolean;
  readonly onRetry: () => void;
  readonly onChange: (value: boolean) => void;
}

function failureCopy(reason: BotsWriteFailureReason): string {
  return reason === 'settings_unreadable'
    ? BOT_RESUME_AFTER_USAGE_LIMITS_COPY.unreadable
    : botSettingsFailureCopy(reason);
}

export function BotResumeAfterUsageLimitsSetting({
  value,
  saving,
  failure,
  loadFailed,
  onRetry,
  onChange,
}: BotResumeAfterUsageLimitsSettingProps): JSX.Element {
  const id = useId();
  const copy = BOT_RESUME_AFTER_USAGE_LIMITS_COPY;
  if (value === null && !loadFailed) {
    return (
      <DelayedLoadingPlaceholder>
        <Skeleton
          loading
          label={copy.loading}
          testId="bot-settings-resume-after-usage-limits-skeleton"
        >
          <FormField label={copy.label} id={id} description={copy.description}>
            {(control) => (
              <ToggleSwitch
                id={control.id}
                label={copy.label}
                describedBy={control['aria-describedby']}
                checked
                disabled
                onChange={(): void => undefined}
              />
            )}
          </FormField>
        </Skeleton>
      </DelayedLoadingPlaceholder>
    );
  }
  return (
    <FormField
      label={copy.label}
      id={id}
      description={copy.description}
      dataTestId="bot-settings-resume-after-usage-limits-field"
    >
      {(control) => (
        <>
          <ToggleSwitch
            id={control.id}
            label={copy.label}
            describedBy={control['aria-describedby']}
            checked={value === true}
            busy={saving}
            disabled={value === null || saving}
            onChange={(next): void => {
              if (next !== value) onChange(next);
            }}
            dataTestId="bot-settings-resume-after-usage-limits"
          />
          {failure === null ? null : (
            <Notice
              intent="attention"
              announcement="assertive"
              data-testid="bot-settings-resume-after-usage-limits-failure"
            >
              {failureCopy(failure)}
            </Notice>
          )}
          {loadFailed ? (
            <ErrorState
              space="panel"
              message={copy.loadFailed}
              onRetry={onRetry}
              testId="bot-settings-resume-after-usage-limits-load-error"
              retryTestId="bot-settings-resume-after-usage-limits-retry"
            />
          ) : null}
        </>
      )}
    </FormField>
  );
}
