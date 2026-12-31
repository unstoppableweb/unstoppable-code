import type { JSX } from 'react';
import { BotModeDefaultSettings } from '@canopy/ui-app/bots';
import {
  useDesktopBotModeDefaults,
  useDesktopBotModesEnabled,
} from '@/lib/bots/desktop-bot-mode';

export function DesktopBotModeSettings(): JSX.Element | null {
  const enabled = useDesktopBotModesEnabled();
  if (!enabled) return null;
  return <DesktopBotModeSettingsBody />;
}

function DesktopBotModeSettingsBody(): JSX.Element {
  const state = useDesktopBotModeDefaults(true);
  return (
    <BotModeDefaultSettings
      value={state.value}
      loadFailed={state.loadFailed}
      onRetry={state.retry}
      saving={state.saving}
      saveFailed={state.saveFailed}
      onChange={state.save}
      org={state.org}
    />
  );
}
