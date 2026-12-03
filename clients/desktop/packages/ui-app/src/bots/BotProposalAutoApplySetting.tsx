'use client';

import { useId, type JSX } from 'react';
import {
  Notice,
  SettingsRowsRow,
  SettingsRowsSection,
  ToggleSwitch,
} from '@canopy/ui-shared/components';
import { BOT_PROPOSAL_AUTO_APPLY_COPY } from './bots-copy';

export interface BotProposalAutoApplySettingProps {
  /** Whether pin and sidebar proposals apply without asking; null while read. */
  readonly enabled: boolean | null;
  readonly saving: boolean;
  /** The last Turn off didn't save. */
  readonly failed: boolean;
  readonly onTurnOff: () => void;
  readonly testIdPrefix?: string;
}

/**
 * A Bot's "Don't ask again" choice for agents' pin and sidebar proposals
 * (CAN-8702), in Bot settings. Only a proposal card's Apply turns it on, so
 * here the switch only turns it off; while off it says how to turn it on.
 */
export function BotProposalAutoApplySetting({
  enabled,
  saving,
  failed,
  onTurnOff,
  testIdPrefix = 'bot-settings',
}: BotProposalAutoApplySettingProps): JSX.Element {
  const descriptionId = useId();
  return (
    <SettingsRowsSection
      title={BOT_PROPOSAL_AUTO_APPLY_COPY.title}
      dataTestId={`${testIdPrefix}-proposal-auto-apply-section`}
    >
      <SettingsRowsRow
        label={BOT_PROPOSAL_AUTO_APPLY_COPY.label}
        description={
          <span id={descriptionId}>
            {enabled === true
              ? BOT_PROPOSAL_AUTO_APPLY_COPY.onDescription
              : BOT_PROPOSAL_AUTO_APPLY_COPY.offDescription}
          </span>
        }
        control={
          <ToggleSwitch
            label={BOT_PROPOSAL_AUTO_APPLY_COPY.label}
            describedBy={descriptionId}
            checked={enabled === true}
            busy={enabled === null || saving}
            disabled={enabled !== true || saving}
            onChange={(next): void => {
              if (!next) onTurnOff();
            }}
            dataTestId={`${testIdPrefix}-proposal-auto-apply`}
          />
        }
        dataTestId={`${testIdPrefix}-proposal-auto-apply-row`}
      >
        {failed ? (
          <Notice
            intent="attention"
            announcement="assertive"
            title={BOT_PROPOSAL_AUTO_APPLY_COPY.failedTitle}
            data-testid={`${testIdPrefix}-proposal-auto-apply-failure`}
          >
            {BOT_PROPOSAL_AUTO_APPLY_COPY.failedBody}
          </Notice>
        ) : null}
      </SettingsRowsRow>
    </SettingsRowsSection>
  );
}
