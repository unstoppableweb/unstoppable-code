'use client';

import { useId, type JSX } from 'react';
import { SettingsRowsRow, ToggleSwitch } from '@canopy/ui-shared/components';
import { BOT_RESUME_AFTER_USAGE_LIMITS_COPY } from './bots-copy';

export interface BotResumeAfterUsageLimitsSettingProps {
  readonly value: boolean | null;
  readonly onChange: (value: boolean) => void;
}

export function BotResumeAfterUsageLimitsSetting({
  value,
  onChange,
}: BotResumeAfterUsageLimitsSettingProps): JSX.Element {
  const id = useId();
  const { label } = BOT_RESUME_AFTER_USAGE_LIMITS_COPY;
  return (
    <SettingsRowsRow
      label={label}
      htmlFor={id}
      dataTestId="bot-settings-resume-after-usage-limits-field"
      controlLoading={value === null}
      control={
        <ToggleSwitch
          id={id}
          size="sm"
          label={label}
          checked={value === true}
          disabled={value === null}
          onChange={onChange}
          dataTestId="bot-settings-resume-after-usage-limits"
        />
      }
    />
  );
}
