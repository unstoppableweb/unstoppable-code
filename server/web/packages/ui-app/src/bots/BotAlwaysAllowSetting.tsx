'use client';

import { useId, type JSX } from 'react';
import {
  Notice,
  SettingsRowsRow,
  ToggleSwitch,
} from '@canopy/ui-shared/components';
import { BOT_ALWAYS_ALLOW_COPY } from './bots-copy';

export interface BotAlwaysAllowSettingProps {
  /** Whether it is on; null while read, or when it couldn't be read. */
  readonly enabled: boolean | null;
  readonly saving: boolean;
  /** The last read or change that failed. */
  readonly failed: 'load' | 'save' | null;
  readonly onChange: (enabled: boolean) => void;
  readonly testId?: string;
}

/**
 * The person's Always allow Bot changes switch (CAN-9953): one for every
 * Bot. What it covers, and what asks every time, shows whether it is on or
 * off, since turning it on here is the person's consent to all of it. The
 * list says what `botProposalChangeDecision` allows; change them together.
 * Routine changes never ask, whatever the switch says.
 */
export function BotAlwaysAllowSetting({
  enabled,
  saving,
  failed,
  onChange,
  testId = 'settings-bots-always-allow',
}: BotAlwaysAllowSettingProps): JSX.Element {
  const descriptionId = useId();
  const listsId = useId();
  const copy = BOT_ALWAYS_ALLOW_COPY;
  return (
    <SettingsRowsRow
      label={copy.label}
      description={<span id={descriptionId}>{copy.description}</span>}
      control={
        <ToggleSwitch
          label={copy.label}
          describedBy={`${descriptionId} ${listsId}`}
          checked={enabled === true}
          busy={(enabled === null && failed === null) || saving}
          disabled={enabled === null || saving}
          onChange={onChange}
          dataTestId={testId}
        />
      }
      dataTestId={`${testId}-row`}
    >
      <div
        id={listsId}
        className="flex flex-col gap-2 text-xs fg-secondary"
        data-testid={`${testId}-covers`}
      >
        {[copy.covered, copy.asks].map(({ title, items }) => (
          <div key={title}>
            <p className="font-medium fg-primary">{title}</p>
            <ul className="list-disc pl-4">
              {items.map((item) => (
                <li key={item}>{item}</li>
              ))}
            </ul>
          </div>
        ))}
        <p>{copy.personOnly}</p>
      </div>
      {failed !== null ? (
        <Notice
          intent="attention"
          announcement="assertive"
          title={copy.failed[failed].title}
          data-testid={`${testId}-failure`}
        >
          {copy.failed[failed].body}
        </Notice>
      ) : null}
    </SettingsRowsRow>
  );
}
