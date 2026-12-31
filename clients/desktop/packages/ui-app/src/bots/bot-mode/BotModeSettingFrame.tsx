'use client';

import type { JSX, ReactNode } from 'react';
import type { EffectiveBotMode } from '@canopy/protocol/bots/bot-mode';
import {
  Fieldset,
  FORM_FIELD_DESCRIPTION_CLASS,
  FORM_FIELD_LABEL_CLASS,
  SettingsRowsRow,
  Stack,
} from '@canopy/ui-shared/components';
import {
  botModeLabel,
  botModeSourceCopy,
  type BotModeOrgScope,
} from './bot-mode-copy';
import { BotModeGlyph } from './BotModeChoices';

export type BotModeSettingLayout = 'field' | 'row';

const SETTING_LABEL = 'Bot mode';

export function BotModeSettingFrame({
  layout,
  description,
  children,
}: {
  readonly layout: BotModeSettingLayout;
  readonly description: string;
  readonly children: ReactNode;
}): JSX.Element {
  if (layout === 'row')
    return (
      <SettingsRowsRow
        label={SETTING_LABEL}
        description={description}
        contentGap="item"
        dataTestId="bot-mode-setting"
      >
        {children}
      </SettingsRowsRow>
    );
  return (
    <Fieldset
      gap="control"
      legend={<span className={FORM_FIELD_LABEL_CLASS}>{SETTING_LABEL}</span>}
      data-testid="bot-mode-setting"
    >
      <span className={FORM_FIELD_DESCRIPTION_CLASS}>{description}</span>
      <Stack gap="item">{children}</Stack>
    </Fieldset>
  );
}

export function BotModeInForce({
  effective,
  org,
}: {
  readonly effective: Pick<
    EffectiveBotMode,
    'mode' | 'source' | 'cappedByOrg' | 'unconfirmed'
  >;
  readonly org: BotModeOrgScope | null;
}): JSX.Element {
  return (
    <span
      className="flex items-center gap-1.5 text-xs fg-tertiary"
      data-testid="bot-mode-effective"
    >
      Now
      <BotModeGlyph mode={effective.mode} size="sm" />
      <span className="fg-secondary">{botModeLabel(effective.mode)}</span>
      <span>· {botModeSourceCopy(effective, org)}</span>
    </span>
  );
}
