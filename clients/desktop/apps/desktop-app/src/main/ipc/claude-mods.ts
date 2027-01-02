import {
  parseClaudeModsGetArgs,
  parseClaudeModsUpdate,
  type ClaudeModsGetArgs,
  type ClaudeModsState,
  type ClaudeModsUpdateResult,
} from '@canopy/protocol/claude-mods';
import { parseClaudeModSurfaceCommandArgs } from '@canopy/protocol/extension-ui';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import {
  getClaudeModsInDaemon,
  sendClaudeModSurfaceCommandInDaemon,
  updateClaudeModsInDaemon,
} from '../lib/daemon-claude-mods-route';
import { KeyedAsyncLock } from '../lib/keyed-async-lock';
import {
  isRemoteBridgeSender,
  listGoneRemoteBridgeIds,
} from '../remote-control/host/bridge-window';
import { registerIpcHandler } from './register';

const AGREE_AT_COMPUTER =
  'Changed agent settings can only be allowed on the computer where the project is. Open this chat in the app there.';

const isFromAnotherDevice = (sender: { readonly id: number }): boolean =>
  isRemoteBridgeSender(sender) || listGoneRemoteBridgeIds().includes(sender.id);

export function registerClaudeModsHandlers(): void {
  registerIpcHandler(
    IPC_CHANNELS.claudeModsGet,
    async ({ sender }, args: unknown): Promise<ClaudeModsState> => {
      const parsedArgs: ClaudeModsGetArgs | null = parseClaudeModsGetArgs(args);
      if (parsedArgs === null) {
        throw new Error('Invalid Claude Mod get arguments.');
      }
      const { agentSettings, ...others } = parsedArgs;
      return await getClaudeModsInDaemon(
        agentSettings && isFromAnotherDevice(sender) ? others : parsedArgs,
      );
    },
  );

  registerIpcHandler(
    IPC_CHANNELS.claudeModsUpdate,
    async ({ sender }, request: unknown): Promise<ClaudeModsUpdateResult> => {
      const update = parseClaudeModsUpdate(request);
      if (update === null) return { ok: false, code: 'invalid-input' };
      if (
        update.action === 'agree-agent-settings' &&
        isFromAnotherDevice(sender)
      )
        throw new Error(AGREE_AT_COMPUTER);
      return await updateClaudeModsInDaemon(update);
    },
  );

  const surfaceCommands = new KeyedAsyncLock();
  registerIpcHandler(
    IPC_CHANNELS.claudeModSurfaceCommand,
    async (_event, args: unknown): Promise<void> => {
      const parsed = parseClaudeModSurfaceCommandArgs(args);
      if (parsed === null) {
        throw new Error('Invalid Claude Mod surface command.');
      }

      const key = JSON.stringify([
        parsed.projectId,
        parsed.worktreeId,
        parsed.chatId,
      ]);
      const { reply } = await surfaceCommands.run(key, () =>
        sendClaudeModSurfaceCommandInDaemon(parsed),
      );
      await reply;
    },
  );
}
