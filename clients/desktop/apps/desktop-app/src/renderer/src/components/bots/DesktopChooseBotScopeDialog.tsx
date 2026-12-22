import { useMemo, useState, type JSX } from 'react';
import { botPinsOutsideScope, suggestBotScope } from '@canopy/app-state/bots';
import type { BotRecord } from '@canopy/protocol/canopy-core/core';
import {
  serializeWorkspaceContext,
  type WorkspaceContext,
} from '@canopy/protocol/workspace-context';
import { BOT_SCOPE_COPY, ChooseBotScopeDialog } from '@canopy/ui-app/bots';
import type { DesktopBotsScope } from './useDesktopBotsScope';

/**
 * CAN-10684 rule J on desktop: "Where does <Bot> belong?" with Personal and
 * the person's organizations, the suggested one preselected, and the pinned
 * projects each choice unpins named before Confirm.
 */
export function DesktopChooseBotScopeDialog({
  bot,
  scope,
  onConfirm,
  onClose,
}: {
  /** The Bot as stored, with every pin. */
  readonly bot: BotRecord;
  readonly scope: DesktopBotsScope;
  readonly onConfirm: (target: WorkspaceContext) => Promise<boolean>;
  readonly onClose: () => void;
}): JSX.Element {
  const { choices, context, projectOwner, projectName } = scope;
  const options = useMemo(
    () =>
      choices.map((choice) => ({
        key: serializeWorkspaceContext(choice.scope),
        label: choice.label,
        scope: choice.scope,
      })),
    [choices],
  );
  // Fixed while the dialog is open: a later suggestion never moves the
  // person's pick.
  const [suggestion] = useState(() =>
    suggestBotScope(bot, choices, context, projectOwner),
  );
  const scopeOf = (key: string): WorkspaceContext | null =>
    options.find((option) => option.key === key)?.scope ?? null;
  return (
    <ChooseBotScopeDialog
      botName={bot.name}
      options={options}
      preselected={
        suggestion === null
          ? null
          : serializeWorkspaceContext(suggestion.choice.scope)
      }
      reason={
        suggestion?.fromPins === true
          ? BOT_SCOPE_COPY.suggestedFromPins(suggestion.choice.label)
          : null
      }
      unpinnedNames={(key): readonly string[] => {
        const target = scopeOf(key);
        if (target === null) return [];
        return botPinsOutsideScope(bot, target, projectOwner).flatMap((pin) => {
          const name = projectName(pin.projectId);
          return name === null ? [] : [name];
        });
      }}
      onConfirm={async (key): Promise<boolean> => {
        const target = scopeOf(key);
        return target === null ? false : onConfirm(target);
      }}
      onClose={onClose}
    />
  );
}
