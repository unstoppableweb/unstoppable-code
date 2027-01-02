import { randomUUID } from 'node:crypto';
import { CanopyOperationError } from '@canopy/core-runtime';
import { normalizePluginSelectionTombstones } from '@canopy/core-runtime/node/workspace/plugin-selection-tombstones';
import type {
  ChatTabPluginSelections,
  ChatUpdatePluginsRequest,
  ChatUpdatePluginsResponse,
} from '@canopy/desktop-shared/types';
import type { readHostedTurnSettings } from './daemon-chat-hosted-turn-settings';
import { markSessionAfterPluginSave } from './daemon-chat-session-marks';
import {
  sendHeldPairedSettings,
  waitForPairedSettingsOwnerStream,
} from './paired-settings-guard';
import { REMOTE_SETTINGS_REVOKED_REASON } from './remote-chat-settings-dispatch';

type SavedPlugins = Pick<
  ChatUpdatePluginsResponse,
  'pluginSelections' | 'disabledGlobalPluginSelections' | 'deferredToolsAllowed'
>;
type Target = { projectId: string; worktreeId: string; chatId: string };

export interface PluginSaveOptions {
  readonly projectDefaultsChangedSince?: (
    request: ChatUpdatePluginsRequest,
  ) => Promise<ChatTabPluginSelections | null>;
  readonly storedSettings?: typeof readHostedTurnSettings;
  readonly remote?: boolean;
  readonly canCommitSettings?: () => boolean;
  readonly updateTerminal?: (
    target: Target,
    saved: SavedPlugins,
  ) => Promise<void>;
}

interface PluginSaveReply {
  readonly outcome: string;
  readonly reason?: string;
}

function unservedPluginSave(request: ChatUpdatePluginsRequest): string[] {
  return [
    ...(request.materializeCodexThread ? ['materializeCodexThread'] : []),
  ];
}

export async function updateTerminalPlugins(
  { projectId, worktreeId, chatId }: Target,
  { pluginSelections, deferredToolsAllowed }: SavedPlugins,
): Promise<void> {
  const [{ getClaudeTerminalSessionService }, { getDesktopIntegrationServer }] =
    await Promise.all([
      import('../integration/claude-terminal-session-service'),
      import('../integration/desktop-integration-server'),
    ]);
  const terminals = getClaudeTerminalSessionService();
  terminals.updateDeferredToolsContext(projectId, worktreeId, chatId, {
    pluginSelections,
    ...(deferredToolsAllowed !== undefined && { deferredToolsAllowed }),
  });
  const sessionKey = terminals.getState(
    projectId,
    worktreeId,
    chatId,
  )?.sessionKey;
  if (!sessionKey) return;
  const server = getDesktopIntegrationServer();
  server.updateCanopyWorktreeSessionPluginSelections(
    sessionKey,
    pluginSelections,
  );
  if (deferredToolsAllowed !== undefined)
    server.updateCanopyWorktreeSessionDeferredToolsAllowed(
      sessionKey,
      deferredToolsAllowed,
    );
}

async function saveToWaitingHookChat(
  target: Target,
  { pluginSelections, deferredToolsAllowed }: SavedPlugins,
  canCommitSettings?: () => boolean,
): Promise<boolean> {
  const { hasQueuedHookChat, updateQueuedHookChatPluginSelections } =
    await import('../lib/hook-chat');
  if (!hasQueuedHookChat(target)) return false;
  if (canCommitSettings?.() === false)
    throw new Error(REMOTE_SETTINGS_REVOKED_REASON);
  updateQueuedHookChatPluginSelections({
    ...target,
    pluginSelections,
    deferredToolsAllowed,
  });
  return true;
}

async function onStoredLists(
  request: ChatUpdatePluginsRequest,
  options: PluginSaveOptions,
): Promise<ChatUpdatePluginsRequest> {
  const [{ pluginSaveOnStored }, { readHostedTurnSettings: readOnDaemon }] =
    await Promise.all([
      import('./daemon-chat-window-plugins'),
      import('./daemon-chat-hosted-turn-settings'),
    ]);
  return pluginSaveOnStored(request, options.storedSettings ?? readOnDaemon);
}

export async function savePluginsOnDaemon(
  request: ChatUpdatePluginsRequest,
  options: PluginSaveOptions,
  send: (params: unknown) => Promise<PluginSaveReply | null>,
): Promise<ChatUpdatePluginsResponse> {
  const unsupported = unservedPluginSave(request);
  if (unsupported.length > 0)
    throw new CanopyOperationError({
      kind: 'capability_unavailable',
      message: 'Daemon chats do not serve these fields.',
      details: { reason: 'unserved', unsupported },
      retry: { kind: 'never' },
    });
  const { projectId, worktreeId, chatId, expectedCurrentThreadId } = request;
  const { canCommitSettings } = options;
  if (canCommitSettings) {
    if (!canCommitSettings()) throw new Error(REMOTE_SETTINGS_REVOKED_REASON);
    await waitForPairedSettingsOwnerStream();
    if (!canCommitSettings()) throw new Error(REMOTE_SETTINGS_REVOKED_REASON);
  }
  if (request.basedOnProjectDefaults !== undefined) {
    const changedSince =
      options.projectDefaultsChangedSince ??
      (await import('../plugins/picker-defaults-base'))
        .projectDefaultsChangedSince;
    const projectDefaults = await changedSince(request);
    if (projectDefaults !== null)
      return {
        pluginSelections: request.pluginSelections,
        defaultsChanged: { projectDefaults },
      };
  }
  const merged = await onStoredLists(request, options);
  const { pluginSelections, deferredToolsAllowed } = merged;
  const disabledGlobalPluginSelections =
    merged.disabledGlobalPluginSelections === undefined
      ? undefined
      : (normalizePluginSelectionTombstones(
          merged.disabledGlobalPluginSelections,
        ) ?? {});
  const saved = {
    pluginSelections,
    ...(disabledGlobalPluginSelections !== undefined && {
      disabledGlobalPluginSelections,
    }),
    ...(deferredToolsAllowed !== undefined && { deferredToolsAllowed }),
  };
  const commandId = `plugins-${randomUUID()}`;
  const command = {
    type: 'chat.patch_tab_settings' as const,
    tabId: chatId,
    patch: {
      ...saved,
      ...(expectedCurrentThreadId !== undefined && {
        sdkSessionId: expectedCurrentThreadId,
      }),
    },
  };
  const save = (
    pairedSettingsGuardId?: string,
  ): Promise<PluginSaveReply | null> =>
    send({
      projectId,
      worktreeId,
      commandId,
      action: {
        ...command,
        ...(pairedSettingsGuardId !== undefined && { pairedSettingsGuardId }),
      },
      _meta: { idempotencyKey: commandId },
    });
  const result = await markSessionAfterPluginSave(request, async () =>
    canCommitSettings
      ? await sendHeldPairedSettings(
          { projectId, worktreeId, commandId, command },
          canCommitSettings,
          async (guardId) =>
            (await save(guardId)) ?? {
              outcome: 'rejected',
              reason: 'The chat plugins were not saved.',
            },
          { waited: true },
        )
      : await save(),
  );
  const stored =
    !result ||
    result.outcome === 'applied' ||
    result.outcome === 'already_applied';
  const target = { projectId, worktreeId, chatId };
  const waits =
    (stored || result.outcome === 'not_found') &&
    (await saveToWaitingHookChat(
      target,
      saved,
      stored ? undefined : canCommitSettings,
    ));
  if (!stored && !waits)
    throw new Error(result.reason ?? 'The chat plugins were not saved.');
  await (options.updateTerminal ?? updateTerminalPlugins)(target, saved);
  if (options.remote !== true) return saved;
  return {
    pluginSelections: request.pluginSelections,
    ...(request.disabledGlobalPluginSelections !== undefined && {
      disabledGlobalPluginSelections: request.disabledGlobalPluginSelections,
    }),
    ...(request.deferredToolsAllowed !== undefined && {
      deferredToolsAllowed: request.deferredToolsAllowed,
    }),
  };
}
