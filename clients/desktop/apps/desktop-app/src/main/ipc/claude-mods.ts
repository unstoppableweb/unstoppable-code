import {
  parseClaudeModsGetArgs,
  parseClaudeModsUpdate,
  type ClaudeModsGetArgs,
  type ClaudeModsState,
  type ClaudeModsUpdateResult,
} from '@canopy/protocol/claude-mods';
import { parseClaudeModSurfaceCommandArgs } from '@canopy/protocol/extension-ui';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import { claudeRuntime } from '@canopy/core-runtime/node/agent/providers/claude';
import {
  getClaudeModsInDaemon,
  updateClaudeModsInDaemon,
} from '../lib/daemon-claude-mods-route';
import { registerIpcHandler } from './register';

export function registerClaudeModsHandlers(): void {
  registerIpcHandler(
    IPC_CHANNELS.claudeModsGet,
    async (_event, args: unknown): Promise<ClaudeModsState> => {
      const parsedArgs: ClaudeModsGetArgs | null = parseClaudeModsGetArgs(args);
      if (parsedArgs === null) {
        throw new Error('Invalid Claude Mod get arguments.');
      }
      return await getClaudeModsInDaemon(parsedArgs);
    },
  );

  registerIpcHandler(
    IPC_CHANNELS.claudeModsUpdate,
    async (_event, request: unknown): Promise<ClaudeModsUpdateResult> => {
      const update = parseClaudeModsUpdate(request);
      if (update === null) return { ok: false, code: 'invalid-input' };
      return await updateClaudeModsInDaemon(update);
    },
  );

  registerIpcHandler(
    IPC_CHANNELS.claudeModSurfaceCommand,
    async (_event, args: unknown): Promise<void> => {
      const parsed = parseClaudeModSurfaceCommandArgs(args);
      if (parsed === null) {
        throw new Error('Invalid Claude Mod surface command.');
      }
      await claudeRuntime().runClaudeModSurfaceCommand(parsed);
    },
  );
}
