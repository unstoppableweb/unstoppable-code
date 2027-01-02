import { useId, useState, type JSX } from 'react';
import {
  AI_CREDITS_ROUTING_MODES,
  type AiCreditsRoutingMode,
  type CanopyApi,
} from '@canopy/desktop-shared/types';
import {
  FieldError,
  SettingsRowFailureActions,
  SettingsRowFailureText,
  SettingsSelect,
  type SettingsRowFailure,
  type SettingsSelectOption,
} from '@canopy/ui-shared/components';
import { invalidateAiCreditsUsageCache } from '@/hooks/useAiCreditsUsage';
import { SettingsRow } from './SettingsLayout';

const WAIT_OPTION: SettingsSelectOption = { value: 'off', label: 'Wait' };
const ON_QUOTA_OPTION: SettingsSelectOption = {
  value: 'on-quota',
  label: 'Use credits automatically',
};
const ALWAYS_OPTION: SettingsSelectOption = {
  value: 'on',
  label: 'Always use credits',
};

const LABEL = 'When a usage limit is reached';

function isRoutingMode(value: string): value is AiCreditsRoutingMode {
  return AI_CREDITS_ROUTING_MODES.some((mode) => mode === value);
}

export function UsageLimitRoutingRow({
  stored,
}: {
  readonly stored: AiCreditsRoutingMode | undefined;
}): JSX.Element {
  const [value, setValue] = useState<AiCreditsRoutingMode | undefined>(stored);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const errorId = useId();
  const options: readonly SettingsSelectOption[] =
    value === 'on'
      ? [WAIT_OPTION, ON_QUOTA_OPTION, ALWAYS_OPTION]
      : [WAIT_OPTION, ON_QUOTA_OPTION];
  const shown = value === 'on' || value === 'on-quota' ? value : 'off';
  return (
    <SettingsRow
      label={LABEL}
      description={
        failed ? (
          <FieldError
            id={errorId}
            announce
            data-testid="settings-usage-limit-routing-error"
          >
            Couldn&rsquo;t save this setting. Try again.
          </FieldError>
        ) : shown === 'off' ? (
          'Keep going on credits when a subscription hits its limit.'
        ) : (
          "Claude chats on credits can't use claude.ai connectors."
        )
      }
      dataTestId="settings-usage-limit-routing"
      control={
        <span className="inline-flex">
          <SettingsSelect
            width="fit"
            data-testid="settings-usage-limit-routing-select"
            {...(failed ? { 'aria-describedby': errorId } : {})}
            options={options}
            value={shown}
            disabled={saving}
            onValueChange={(next): void => {
              if (!isRoutingMode(next) || next === value) return;
              const previous = value;
              setValue(next);
              setSaving(true);
              setFailed(false);
              const api: CanopyApi = window.api;
              void api.savePreferences({ aiCreditsRoutingMode: next }).then(
                () => {
                  setSaving(false);
                  invalidateAiCreditsUsageCache();
                },
                () => {
                  setValue(previous);
                  setSaving(false);
                  setFailed(true);
                },
              );
            }}
          />
        </span>
      }
    />
  );
}

export function UsageLimitRoutingUnreadRow({
  failure,
}: {
  readonly failure: SettingsRowFailure;
}): JSX.Element {
  return (
    <SettingsRow
      label={LABEL}
      description={<SettingsRowFailureText failure={failure} />}
      dataTestId="settings-usage-limit-routing"
      control={<SettingsRowFailureActions failure={failure} />}
    />
  );
}
