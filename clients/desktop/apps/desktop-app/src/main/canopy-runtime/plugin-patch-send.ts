import { CanopyOutcomeUnknownError } from '@canopy/core-client/outcome';
import type { DaemonRoutedLifecycle } from '@canopy/desktop-shared/node/agent-host-route/chat-lifecycle';
import { CoreChatUpdateParamsSchema } from '@canopy/protocol/canopy-core';
import { chatCommandFingerprint } from './chat-command-key-fingerprints';
import type {
  ChatLifecycleRouteOptions,
  LifecycleResult,
} from './daemon-chat-lifecycle-route';
import type { SettingsCommit } from './lifecycle-instructions-route-support';

type Write = (target: DaemonRoutedLifecycle) => Promise<LifecycleResult>;

const MAX_REMEMBERED_PLUGINS = 512;

function isConflict(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('payload' in error))
    return false;
  const { payload } = error;
  return (
    typeof payload === 'object' &&
    payload !== null &&
    'kind' in payload &&
    payload.kind === 'conflict'
  );
}

async function onStoredPlugins(
  target: DaemonRoutedLifecycle,
  { daemon, storedSettings }: ChatLifecycleRouteOptions,
): Promise<DaemonRoutedLifecycle | { readonly refused: string }> {
  if (
    target.operation !== 'core.chat.update' ||
    target.params.action.type !== 'chat.patch_tab_settings' ||
    (daemon && !storedSettings)
  )
    return target;
  const [{ pluginPatchOnStored }, { readHostedTurnSettings }] =
    await Promise.all([
      import('./daemon-chat-window-plugins'),
      import('./daemon-chat-hosted-turn-settings'),
    ]);
  const { projectId, worktreeId } = target.params;
  const saved = await pluginPatchOnStored(
    { projectId, worktreeId },
    target.params.action,
    storedSettings ?? readHostedTurnSettings,
  );
  if ('refused' in saved) return saved;
  const action: Record<string, unknown> = {
    ...target.params.action,
    patch: saved.patch,
  };
  delete action.basedOnChatPlugins;
  return {
    operation: target.operation,
    params: CoreChatUpdateParamsSchema.parse({ ...target.params, action }),
  };
}

export function createPluginPatchSend(
  options: ChatLifecycleRouteOptions,
): (target: DaemonRoutedLifecycle, write: Write) => Promise<LifecycleResult> {
  const commits = new Map<string, SettingsCommit>();
  return async (target, write) => {
    const sent = await onStoredPlugins(target, options);
    if ('refused' in sent)
      return {
        commandId: target.params.commandId,
        revision: 0,
        outcome: 'rejected',
        reason: sent.refused,
      };
    if (sent === target || sent.operation !== 'core.chat.update')
      return write(sent);
    const { projectId, worktreeId, commandId } = target.params;
    const key = JSON.stringify([projectId, worktreeId, commandId]);
    const request = chatCommandFingerprint(target.operation, target.params);
    const earlier = commits.get(key);
    if (earlier && earlier.request !== request) return write(sent);
    commits.set(key, { request, params: sent.params });
    for (const oldest of commits.keys()) {
      if (commits.size <= MAX_REMEMBERED_PLUGINS) break;
      commits.delete(oldest);
    }
    try {
      const result = await write(sent);
      if (result.outcome !== 'conflict' || !earlier) {
        if (result.outcome === 'conflict' || result.outcome === 'rejected')
          commits.delete(key);
        return result;
      }
    } catch (error) {
      if (!earlier || !isConflict(error)) {
        if (!(error instanceof CanopyOutcomeUnknownError)) commits.delete(key);
        throw error;
      }
    }
    commits.set(key, earlier);
    return write({ operation: 'core.chat.update', params: earlier.params });
  };
}
