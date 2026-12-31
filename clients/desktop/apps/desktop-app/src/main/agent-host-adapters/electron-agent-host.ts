import {
  configureAgentHostHooks,
  type AgentHostHooks,
} from '@canopy/core-runtime/node/agent/host-hooks';
import { parseLocalClaudeModSurfacePushEvent } from '@canopy/protocol/extension-ui';
import type { WorkerAgentHostActionRequest } from '@canopy/protocol/canopy-core';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import type { ClaudeModSurfacePushPayload } from '@canopy/desktop-shared/node/agent/providers/claude/claude-mod-surface-bridge';
import { sendToAllWindows } from '../lib/window-send';
import { getWakeLockService } from '../power/wake-lock-service';

const electronAgentHostHooks: AgentHostHooks = Object.freeze({
  wakeLock: Object.freeze({
    acquire: (key: string, reason: string): void => {
      getWakeLockService().acquire(key, reason);
    },
    release: (key: string): void => {
      getWakeLockService().release(key);
    },
  }),
  publishClaudeModSurfacePush: (payload: ClaudeModSurfacePushPayload): void => {
    sendToAllWindows(IPC_CHANNELS.claudeModSurfacePush, payload);
  },
  publishModelGatewayCredentialChanged: (
    organizationId: string,
    gatewayId?: string,
  ): void => {
    if (gatewayId)
      sendToAllWindows(
        IPC_CHANNELS.modelGatewayCredentialChanged,
        organizationId,
        gatewayId,
      );
    else
      sendToAllWindows(
        IPC_CHANNELS.modelGatewayCredentialChanged,
        organizationId,
      );
  },
  tellOfLostDelegateResults: async (
    chat: { projectId: string; worktreeId: string; chatId: string },
    delegates: readonly string[],
    reason: string,
  ): Promise<void> => {
    const { tellOfLostNotice } = await import('./lost-notice-report');
    await tellOfLostNotice(chat, delegates, reason);
  },
});

export function installElectronAgentHostHooks(): void {
  configureAgentHostHooks(electronAgentHostHooks);
}

export function publishDaemonClaudeModSurface(
  request: Extract<
    WorkerAgentHostActionRequest,
    { kind: 'owner.claudeMod.surfacePush' }
  >,
): void {
  const event = parseLocalClaudeModSurfacePushEvent(request);
  if (!event) throw new Error('Invalid Mod surface update.');
  electronAgentHostHooks.publishClaudeModSurfacePush(event);
}
