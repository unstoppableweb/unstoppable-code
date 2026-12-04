'use client';

import { useId, type JSX } from 'react';
import {
  Notice,
  SettingsRowsRow,
  SettingsRowsSection,
  ToggleSwitch,
} from '@canopy/ui-shared/components';
import type { BotProposalCardStandingScope } from '@canopy/ui-shared/components/bots';
import { BOT_PROPOSAL_AUTO_APPLY_COPY } from './bots-copy';

/** The rows, in the order Bot settings lists them. */
const SCOPES: readonly BotProposalCardStandingScope[] = [
  'instructions',
  'details',
  'placement',
];

export interface BotProposalAutoApplySettingProps {
  /**
   * Per kind, whether agents' proposals of that kind apply without asking;
   * null while read.
   */
  readonly enabled: Readonly<
    Record<BotProposalCardStandingScope, boolean>
  > | null;
  /** The kind whose Turn off is saving. */
  readonly saving: BotProposalCardStandingScope | null;
  /** The kind whose last Turn off didn't save. */
  readonly failed: BotProposalCardStandingScope | null;
  readonly onTurnOff: (scope: BotProposalCardStandingScope) => void;
  readonly testIdPrefix?: string;
}

function AutoApplyRow({
  scope,
  enabled,
  saving,
  failed,
  onTurnOff,
  testIdPrefix,
}: {
  readonly scope: BotProposalCardStandingScope;
  readonly enabled: boolean | null;
  readonly saving: boolean;
  readonly failed: boolean;
  readonly onTurnOff: (scope: BotProposalCardStandingScope) => void;
  readonly testIdPrefix: string;
}): JSX.Element {
  const descriptionId = useId();
  const copy = BOT_PROPOSAL_AUTO_APPLY_COPY.scopes[scope];
  const testId = `${testIdPrefix}-proposal-auto-apply-${scope}`;
  return (
    <SettingsRowsRow
      label={copy.label}
      description={
        <span id={descriptionId}>
          {enabled === true ? copy.onDescription : copy.offDescription}
        </span>
      }
      control={
        <ToggleSwitch
          label={copy.label}
          describedBy={descriptionId}
          checked={enabled === true}
          busy={enabled === null || saving}
          disabled={enabled !== true || saving}
          onChange={(next): void => {
            if (!next) onTurnOff(scope);
          }}
          dataTestId={testId}
        />
      }
      dataTestId={`${testId}-row`}
    >
      {failed ? (
        <Notice
          intent="attention"
          announcement="assertive"
          title={BOT_PROPOSAL_AUTO_APPLY_COPY.failedTitle}
          data-testid={`${testId}-failure`}
        >
          {copy.failedBody}
        </Notice>
      ) : null}
    </SettingsRowsRow>
  );
}

/**
 * A Bot's "Don't ask again" choices for agents' proposals, one row per kind
 * of change (CAN-8702, CAN-8925), in Bot settings. Only a proposal card's
 * Apply turns one on, so here each switch only turns it off; while off it
 * says how to turn it on.
 */
export function BotProposalAutoApplySetting({
  enabled,
  saving,
  failed,
  onTurnOff,
  testIdPrefix = 'bot-settings',
}: BotProposalAutoApplySettingProps): JSX.Element {
  return (
    <SettingsRowsSection
      title={BOT_PROPOSAL_AUTO_APPLY_COPY.title}
      dataTestId={`${testIdPrefix}-proposal-auto-apply-section`}
    >
      {SCOPES.map((scope) => (
        <AutoApplyRow
          key={scope}
          scope={scope}
          enabled={enabled === null ? null : enabled[scope]}
          saving={saving === scope}
          failed={failed === scope}
          onTurnOff={onTurnOff}
          testIdPrefix={testIdPrefix}
        />
      ))}
    </SettingsRowsSection>
  );
}
