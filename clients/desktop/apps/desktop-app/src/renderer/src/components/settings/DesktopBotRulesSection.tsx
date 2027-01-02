import { useCallback, useMemo, type JSX } from 'react';
import { useSharedBotsSnapshot } from '@canopy/app-state/bots';
import { BOT_SAVED_RULES_COPY, BotSavedRuleRows } from '@canopy/ui-app/bots';
import {
  botSavedRulesFor,
  useDesktopBotSavedRules,
} from '@/lib/bots/bot-saved-rules';
import { SettingsGroup, SettingsRow, SettingsSection } from './SettingsLayout';

export function DesktopBotRulesSection(): JSX.Element | null {
  const saved = useDesktopBotSavedRules();
  const snapshot = useSharedBotsSnapshot();
  const names = useMemo(
    () =>
      new Map<string, string>(
        snapshot.status === 'ready'
          ? snapshot.bots.map((bot) => [bot.botId, bot.name])
          : [],
      ),
    [snapshot],
  );
  const botName = useCallback(
    (botId: string): string => names.get(botId) ?? 'This Bot',
    [names],
  );
  if (!saved.enabled) return null;
  const rules =
    saved.listed === null ? null : botSavedRulesFor(saved.listed, null);
  if (rules !== null && rules.length === 0 && saved.problem === null)
    return null;
  return (
    <SettingsSection
      title={BOT_SAVED_RULES_COPY.permissionsTitle}
      description={BOT_SAVED_RULES_COPY.permissionsDescription}
    >
      <SettingsGroup dataTestId="approval-bot-rules-table">
        {rules === null ? (
          saved.unavailable ? (
            <SettingsRow label={BOT_SAVED_RULES_COPY.unavailable} />
          ) : null
        ) : (
          <BotSavedRuleRows
            rules={rules}
            botName={botName}
            removing={saved.removing}
            onRemove={saved.remove}
          />
        )}
        {saved.problem !== null ? <SettingsRow label={saved.problem} /> : null}
      </SettingsGroup>
    </SettingsSection>
  );
}
