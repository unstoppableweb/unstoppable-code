import {
  AgentPortError,
  type AgentActionCall,
  type AgentRemoteControlDialogOpenResult,
  type AgentRemoteControlDialogPort,
} from '@canopy/agent-actions';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import { REMOTE_CONTROL_LABEL } from '@canopy/protocol/ui-labels';
import type { CanopyInjectedToolRuntime } from '../canopy-tools/core';
import {
  sendToWindowDetailed,
  type SendableBrowserWindow,
} from '../lib/window-send';

type RemoteControlServiceLike = {
  getState(request?: { discover?: boolean }): Promise<{ available?: boolean }>;
};

export interface DesktopRemoteControlDialogPortDeps {
  getWindow(
    call: AgentActionCall<CanopyInjectedToolRuntime>,
  ): SendableBrowserWindow | null;
  service(): Promise<RemoteControlServiceLike | null>;
}

function windowUnavailable(): AgentPortError {
  return new AgentPortError(
    'surface_unavailable',
    `The ${REMOTE_CONTROL_LABEL} dialog could not be reached because this chat has no open window. Retry once the window is open.`,
    true,
  );
}

function isOpenWindow(
  window: SendableBrowserWindow | null,
): window is SendableBrowserWindow {
  return window !== null && !window.isDestroyed();
}

export function createDesktopRemoteControlDialogPort(
  deps: DesktopRemoteControlDialogPortDeps,
): AgentRemoteControlDialogPort<CanopyInjectedToolRuntime> {
  return {
    open: async (call): Promise<AgentRemoteControlDialogOpenResult> => {
      const window = deps.getWindow(call);
      if (!isOpenWindow(window)) throw windowUnavailable();
      const service = await deps.service();
      if (!service) return { status: 'unavailable' };
      const state = await service.getState({ discover: false });
      if (state.available === false) return { status: 'unavailable' };
      const delivery = sendToWindowDetailed(
        window,
        IPC_CHANNELS.remoteControlDialogRequest,
        { open: true },
      );
      if (!delivery.delivered) throw windowUnavailable();
      return { status: 'opened' };
    },
    close: (call): Promise<void> => {
      const delivery = sendToWindowDetailed(
        deps.getWindow(call),
        IPC_CHANNELS.remoteControlDialogRequest,
        { open: false },
      );
      if (!delivery.delivered) return Promise.reject(windowUnavailable());
      return Promise.resolve();
    },
  };
}

export const desktopRemoteControlDialogPort =
  createDesktopRemoteControlDialogPort({
    getWindow: (call) =>
      call.host.worktreeActionRuntime?.getWindow() ??
      call.host.settingsWindow?.() ??
      null,
    service: async () => {
      const { getRemoteControlRuntime } =
        await import('../remote-control/electron-remote-control');
      return getRemoteControlRuntime()?.service ?? null;
    },
  });
