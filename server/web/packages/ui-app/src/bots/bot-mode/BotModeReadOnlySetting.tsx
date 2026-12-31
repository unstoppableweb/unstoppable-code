'use client';

import type { JSX } from 'react';
import {
  BOT_MODE_DEFAULT,
  type EffectiveBotMode,
} from '@canopy/protocol/bots/bot-mode';
import {
  DelayedLoadingPlaceholder,
  ErrorState,
  Skeleton,
  Stack,
} from '@canopy/ui-shared/components';
import { BOT_MODE_COPY, type BotModeOrgScope } from './bot-mode-copy';
import {
  BotModeInForce,
  BotModeSettingFrame,
  type BotModeSettingLayout,
} from './BotModeSettingFrame';

export interface BotModeReadOnlyView extends Pick<
  EffectiveBotMode,
  'mode' | 'source' | 'cappedByOrg' | 'unconfirmed'
> {
  readonly org: BotModeOrgScope | null;
}

export interface BotModeReadOnlySettingProps {
  readonly layout: BotModeSettingLayout;
  readonly view: BotModeReadOnlyView | null;
  readonly loadFailed: boolean;
  readonly onRetry: () => void;
}

const LOADING_VIEW: BotModeReadOnlyView = {
  mode: BOT_MODE_DEFAULT,
  source: 'built-in',
  cappedByOrg: false,
  org: null,
};

function BotModeReadOnlyFacts({
  view,
}: {
  readonly view: BotModeReadOnlyView;
}): JSX.Element {
  return (
    <Stack gap="tight">
      <BotModeInForce effective={view} org={view.org} />
      <span className="text-xs text-pretty fg-secondary">
        {BOT_MODE_COPY[view.mode].description}
      </span>
    </Stack>
  );
}

export function BotModeReadOnlySetting({
  layout,
  view,
  loadFailed,
  onRetry,
}: BotModeReadOnlySettingProps): JSX.Element {
  return (
    <BotModeSettingFrame
      layout={layout}
      description="How much this Bot does on its own. Change it in the app on your computer."
    >
      {view !== null ? (
        <BotModeReadOnlyFacts view={view} />
      ) : loadFailed ? (
        <ErrorState
          space="panel"
          message="Couldn’t load this Bot’s mode."
          onRetry={onRetry}
          testId="bot-mode-load-error"
          retryTestId="bot-mode-retry"
        />
      ) : (
        <DelayedLoadingPlaceholder>
          <Skeleton
            loading
            label="Loading this Bot’s mode"
            testId="bot-mode-skeleton"
          >
            <BotModeReadOnlyFacts view={LOADING_VIEW} />
          </Skeleton>
        </DelayedLoadingPlaceholder>
      )}
    </BotModeSettingFrame>
  );
}
