import { useCallback, type JSX } from 'react';
import type { BotsClient } from '@canopy/app-core';
import { botPinsOutsideScope } from '@canopy/app-state/bots';
import type { BotRecord } from '@canopy/protocol/canopy-core/core';
import {
  PERSONAL_WORKSPACE_CONTEXT,
  isSameWorkspaceContext,
  parseWorkspaceContext,
  serializeWorkspaceContext,
} from '@canopy/protocol/workspace-context';
import { BOT_SCOPE_COPY, BotScopeField } from '@canopy/ui-app/bots';
import type { DesktopBotsScope } from './useDesktopBotsScope';
import { useBotScopeMove } from './useBotScopeMove';

export function DesktopBotScopeField({
  bot,
  scope,
  bots,
}: {
  readonly bot: BotRecord;
  readonly scope: DesktopBotsScope;
  readonly bots: BotsClient | undefined;
}): JSX.Element | null {
  const move = useBotScopeMove(bots);
  const view = scope.viewOf(bot);
  const current =
    view.scope ??
    (scope.memberships.length === 0 ? PERSONAL_WORKSPACE_CONTEXT : null);
  const choices = scope.choices
    .filter(
      (choice) =>
        current === null || !isSameWorkspaceContext(choice.scope, current),
    )
    .map((choice) => ({
      key: serializeWorkspaceContext(choice.scope),
      label: choice.label,
    }));
  const target = useCallback(
    (key: string) =>
      scope.choices.find(
        (choice) => serializeWorkspaceContext(choice.scope) === key,
      )?.scope ?? parseWorkspaceContext(key),
    [scope],
  );
  if (bot.kind === 'default') return null;
  return (
    <BotScopeField
      currentLabel={
        current === null ? BOT_SCOPE_COPY.notChosen : scope.scopeLabel(current)
      }
      choices={choices}
      unpinnedNames={(key): readonly string[] => {
        const to = target(key);
        if (to === null) return [];
        return botPinsOutsideScope(bot, to, scope.projectOwner).flatMap(
          (pin) => {
            const name = scope.projectName(pin.projectId);
            return name === null ? [] : [name];
          },
        );
      }}
      onMove={async (key): Promise<boolean> => {
        const to = target(key);
        return to === null || move === null ? false : move(bot, to);
      }}
      disabled={move === null}
    />
  );
}
