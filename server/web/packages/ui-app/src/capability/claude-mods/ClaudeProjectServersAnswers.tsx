'use client';

import { useId, type JSX } from 'react';
import { useCapabilities } from '@canopy/app-state';
import type { ClaudeProjectServers } from '@canopy/protocol/claude-mods';
import {
  claudeModsSkippedPluginName,
  Notice,
  SettingsRowsRow,
  ToggleSwitch,
} from '@canopy/ui-shared/components';
import { CLAUDE_PROJECT_SERVERS_COPY } from './claudeModsCopy';
import { claudeProjectServersErrorText } from './claudeProjectServersModel';
import { useClaudeMods } from './useClaudeMods';

export function ClaudeProjectServersAnswers(): JSX.Element | null {
  const hasCapability = useCapabilities().claudeModAdmission === true;
  const { state, pending, error, update } = useClaudeMods(
    undefined,
    undefined,
    true,
  );
  const generatedId = useId();
  const stored = state?.enabled ? (state.projectServers ?? []) : [];
  if (!hasCapability || (stored.length === 0 && !error)) return null;
  const copy = CLAUDE_PROJECT_SERVERS_COPY;

  const change = (
    { pluginId, folder, contentDigest }: ClaudeProjectServers,
    allowed: boolean,
  ): void =>
    update({
      action: 'answer-project-servers',
      pluginId,
      folder,
      contentDigest,
      allowed,
    });

  return (
    <>
      {stored.map((each, index) => {
        const id = `claude-project-servers-${generatedId}-${index}`;
        const name = claudeModsSkippedPluginName(each.pluginId);
        const allowed = each.answer === 'allowed';
        const status =
          each.answer === 'changed'
            ? copy.changedLater
            : each.available
              ? null
              : copy.unavailable;
        return (
          <SettingsRowsRow
            key={`${each.pluginId}:${each.folder}`}
            dataTestId="claude-project-servers-answer"
            label={copy.settingLabel(name)}
            htmlFor={id}
            description={
              <span id={`${id}-description`} className="break-words">
                {copy.settingDescription(each)}
                {each.available ? ` ${copy.servers(each)}` : ''}
                {status !== null ? ` ${status}` : ''}
              </span>
            }
            control={
              <ToggleSwitch
                id={id}
                checked={allowed}
                disabled={pending || (!allowed && !each.available)}
                busy={pending}
                label={copy.settingLabel(name)}
                describedBy={`${id}-description`}
                dataTestId="claude-project-servers-toggle"
                onChange={(next): void => change(each, next)}
              />
            }
          />
        );
      })}
      {error ? (
        <Notice
          errorSource="claude-project-servers-settings-error"
          intent="destructive"
          data-testid="claude-project-servers-settings-error"
        >
          {claudeProjectServersErrorText(error)}
        </Notice>
      ) : null}
    </>
  );
}
