import { dirname } from 'node:path';
import { settingsOnlyInOldFile } from '@canopy/core-runtime/node/user-environment';
import {
  isClaudeFolderVariable,
  isClaudePluginFolders,
  isCodexHomeVariable,
  isLentClaudeVariable,
  takesNoVariables,
  turnGetsVariables,
} from '@canopy/core-runtime/user-environment';
import { resolveEnvironmentForRuntime } from '@canopy/desktop-shared/lib/user-environment';
import {
  getEnvironmentConfigFilePath,
  getLegacyEnvironmentConfigFilePath,
} from '@canopy/execution-engine/canopy-paths';
import {
  CORE_CHAT_MESSAGE_SEND_ASSISTANT_VARIABLES_REVISION,
  CORE_CHAT_MESSAGE_SEND_TURN_VARIABLES_REVISION,
} from '@canopy/protocol/canopy-core';
import { PIPELINE_EDITOR_PROJECT_ID } from '@canopy/protocol/chat-targets';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { readEnvironmentConfig } from '../lib/user-environment-store';
import { openDaemonChatSession } from './daemon-chat-session';

function unread(what: string, error: unknown): true {
  logMainProcessWarn(`[chat] Couldn't read ${what} before a send`, {
    error: error instanceof Error ? error.name : 'unknown',
  });
  return true;
}

export const daemonSendsOlderThan = (revision: number): Promise<boolean> =>
  olderThan('core.chat.message.send', revision);

export const daemonAnswersOlderThan = (revision: number): Promise<boolean> =>
  olderThan('core.chat.question.respond', revision);

async function olderThan(
  operation: 'core.chat.message.send' | 'core.chat.question.respond',
  revision: number,
): Promise<boolean> {
  try {
    const { manifest } = await openDaemonChatSession(
      'electron-main:chat-messaging',
      ['core.chat.write'],
    );
    return (manifest.schemaRevisions?.get(operation) ?? 1) < revision;
  } catch (error) {
    return unread('the version of the background service', error);
  }
}

async function dropsClaudePluginFolders(): Promise<boolean> {
  const [{ getFeatureFlagService }, { CLIENT_FEATURE_FLAGS }] =
    await Promise.all([
      import('../feature-flags'),
      import('@canopy/protocol/feature-flags'),
    ]);
  return getFeatureFlagService().isEnabled(
    CLIENT_FEATURE_FLAGS.canopyDesktopClaudeModAdmission.key,
  );
}

async function notLent(
  names: readonly string[],
  projectId: string,
): Promise<string[]> {
  const lent = names.some(isLentClaudeVariable);
  const inFolder = names.some(isClaudeFolderVariable);
  if (!lent && !inFolder) return [...names];
  const { claudeFolderOf, lendsClaudeCredential } =
    await import('./electron-daemon-owner');
  const [paid, place] = await Promise.all([
    lent && lendsClaudeCredential(projectId),
    inFolder ? claudeFolderOf(projectId) : undefined,
  ]);
  const usualHome = place === undefined;
  return names.filter(
    (name) =>
      !(paid && isLentClaudeVariable(name)) &&
      !(
        isClaudeFolderVariable(name) &&
        (place?.followed === true ||
          (usualHome && name.toUpperCase() !== 'CLAUDE_CONFIG_DIR'))
      ),
  );
}

async function getsVariables(
  agent: string | undefined,
  names: readonly string[],
): Promise<boolean> {
  if (agent !== 'opencode') return turnGetsVariables(agent, names);
  try {
    const [
      { openCodeTurnWithholds },
      { readOpenCodeProviderConfig },
      { getEnhancedEnv },
    ] = await Promise.all([
      import('@canopy/core-runtime/node/agent/host-requests'),
      import('@canopy/desktop-shared/node/opencode/provider-config'),
      import('../pipelines/config-paths'),
    ]);
    const withholds = openCodeTurnWithholds(
      await readOpenCodeProviderConfig(
        getEnhancedEnv({ includeCanopySecrets: false, environment: false }),
      ),
    );
    return !names.some(withholds);
  } catch (error) {
    return !unread("OpenCode's settings", error);
  }
}

export type DaemonTurnVariables =
  | 'given'
  | 'unreadable'
  | 'only_in_old_file'
  | 'home_for_codex'
  | 'withheld'
  | 'older_service';

export async function daemonTurnVariables(
  projectId: string,
  agent: string | undefined,
  { ownKeyIsLent = false }: { readonly ownKeyIsLent?: boolean } = {},
): Promise<DaemonTurnVariables> {
  if (takesNoVariables(agent)) return 'given';
  let names: string[];
  try {
    const { data } = await readEnvironmentConfig();
    if (
      await settingsOnlyInOldFile({
        dataRoot: dirname(getLegacyEnvironmentConfigFilePath()),
        secureDataRoot: dirname(getEnvironmentConfigFilePath()),
      })
    )
      return 'only_in_old_file';
    const { applied } = resolveEnvironmentForRuntime(data, {
      runtime: 'agent',
      workspaceId: projectId,
    });
    names = Object.keys(applied);
    if (
      agent === 'claude' &&
      names.some(isClaudePluginFolders) &&
      (await dropsClaudePluginFolders())
    )
      names = names.filter((name) => !isClaudePluginFolders(name));
    if (ownKeyIsLent && agent === 'claude')
      names = await notLent(names, projectId);
  } catch (error) {
    unread('the environment settings', error);
    return 'unreadable';
  }
  if (names.length === 0) return 'given';
  if (agent === 'codex' && projectId !== PIPELINE_EDITOR_PROJECT_ID) {
    const { givesCodexSettingsVariables } =
      await import('./electron-daemon-owner');
    if (givesCodexSettingsVariables())
      return names.some(isCodexHomeVariable) ? 'home_for_codex' : 'given';
  }
  if (!(await getsVariables(agent, names))) return 'withheld';
  return (await daemonSendsOlderThan(
    projectId === PIPELINE_EDITOR_PROJECT_ID
      ? CORE_CHAT_MESSAGE_SEND_ASSISTANT_VARIABLES_REVISION
      : CORE_CHAT_MESSAGE_SEND_TURN_VARIABLES_REVISION,
  ))
    ? 'older_service'
    : 'given';
}

export async function variablesKeptBy(
  ...asked: Parameters<typeof daemonTurnVariables>
): Promise<
  'settings_environment' | 'variables_unread' | 'home_for_codex' | undefined
> {
  const read = await daemonTurnVariables(...asked);
  if (read === 'given') return undefined;
  if (read === 'unreadable') return 'variables_unread';
  return read === 'home_for_codex' ? read : 'settings_environment';
}

export async function variablesNeedApp(
  projectId: string,
  agent: string | undefined,
  options?: Parameters<typeof daemonTurnVariables>[2],
): Promise<boolean> {
  const read = await daemonTurnVariables(projectId, agent, options);
  return read !== 'given' && read !== 'unreadable' && read !== 'home_for_codex';
}
