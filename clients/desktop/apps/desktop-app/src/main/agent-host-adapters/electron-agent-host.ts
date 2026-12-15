import {
  configureAgentHostHooks,
  type AgentHostHooks,
} from '@canopy/core-runtime/node/agent/host-hooks';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import type { ClaudeModSurfacePushPayload } from '@canopy/desktop-shared/node/agent/providers/claude/claude-mod-surface-bridge';
import { sendToAllWindows } from '../lib/window-send';
import { getWakeLockService } from '../power/wake-lock-service';

/*
 * Electron main's agent host hooks (CAN-9909, Lane 3 PR 1): the only place
 * agent sessions in main reach Electron's power blocker and its windows.
 * Electron main's composition (`canopy-runtime/desktop-runtime`) installs
 * them before any agent session runs; session modules never import this
 * adapter. A daemon agent host installs its own.
 */
const electronAgentHostHooks: AgentHostHooks = Object.freeze({
  wakeLock: Object.freeze({
    acquire: (key: string, reason: string): void => {
      getWakeLockService().acquire(key, reason);
    },
    release: (key: string): void => {
      getWakeLockService().release(key);
    },
  }),
  // The session sends a ClaudeModSurfacePushPayload; the hook's parameter is
  // structural so core-runtime takes no desktop types.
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
});

/** Installs Electron main's hooks; idempotent, and safe after a test reset. */
export function installElectronAgentHostHooks(): void {
  configureAgentHostHooks(electronAgentHostHooks);
}
