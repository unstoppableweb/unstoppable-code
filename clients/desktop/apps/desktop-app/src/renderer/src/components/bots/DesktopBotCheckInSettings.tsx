import type { JSX } from 'react';
import { BOT_ADVANCED_SETTINGS_COPY } from '@canopy/ui-app/bots';
import { BotCheckInSettings } from '@canopy/ui-app/bots/work';
import { ErrorState } from '@canopy/ui-shared/components';
import type { DesktopBotAdvancedDraft } from '@/lib/bots/desktop-bot-advanced-settings';

export function DesktopBotAdvancedLoadError({
  draft,
}: {
  readonly draft: DesktopBotAdvancedDraft;
}): JSX.Element {
  return (
    <ErrorState
      space="panel"
      message={BOT_ADVANCED_SETTINGS_COPY.loadFailed}
      onRetry={draft.retry}
      retrying={draft.retrying}
      testId="bot-settings-advanced-load-error"
      retryTestId="bot-settings-advanced-retry"
    />
  );
}

export function DesktopBotCheckInSettings({
  draft,
}: {
  readonly draft: DesktopBotAdvancedDraft;
}): JSX.Element {
  return draft.loadFailed && draft.values === null ? (
    <DesktopBotAdvancedLoadError draft={draft} />
  ) : (
    <BotCheckInSettings value={draft.values} onChange={draft.change} />
  );
}
