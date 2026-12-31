import { create } from 'zustand';
import { useShallow } from 'zustand/shallow';
import { resolveClientAppError } from '@canopy/desktop-instrumentation/client';
import type { RemoteControlController } from '@canopy/desktop-shared/types';
import { toAppError } from '@canopy/protocol/app-errors';
import {
  deviceKindLabel,
  isRemoteControllerLive,
} from '@canopy/ui-app/remote-control';
import { inlineFailure, type InlineFailure } from '@/lib/inline-app-error';
import { useRemoteControlStore } from '@/stores/remoteControlStore';

export function remoteControlStatusSentence(
  controllers: readonly Pick<RemoteControlController, 'name' | 'kind'>[],
): string {
  const [only] = controllers;
  if (controllers.length === 1 && only) {
    return only.kind === 'hosted'
      ? `${deviceKindLabel('hosted')} are working on this computer`
      : `${only.name} is controlling this computer`;
  }
  return controllers.some((controller) => controller.kind === 'hosted')
    ? `${controllers.length} devices are connected to this computer`
    : `${controllers.length} devices are controlling this computer`;
}

const announcedThisLaunch = new Set<string>();
const forgetWhenGone = new Set<string>();

export function settleConnectAnnouncements(
  liveDeviceIds: ReadonlySet<string>,
): void {
  for (const deviceId of forgetWhenGone) {
    if (liveDeviceIds.has(deviceId)) continue;
    forgetWhenGone.delete(deviceId);
    announcedThisLaunch.delete(deviceId);
  }
}

export function claimConnectAnnouncement(deviceId: string): boolean {
  if (announcedThisLaunch.has(deviceId)) return false;
  announcedThisLaunch.add(deviceId);
  return true;
}

function selectLiveControllers(
  store: ReturnType<typeof useRemoteControlStore.getState>,
): RemoteControlController[] {
  return store.context.mode === 'local'
    ? store.state.controllers.filter(isRemoteControllerLive)
    : [];
}

function liveControllerIds(): ReadonlySet<string> {
  return new Set(
    selectLiveControllers(useRemoteControlStore.getState()).map(
      (controller) => controller.deviceId,
    ),
  );
}

export function useLiveRemoteControllers(): readonly RemoteControlController[] {
  return useRemoteControlStore(useShallow(selectLiveControllers));
}

interface RemoteControlStatusUiState {
  readonly open: boolean;
  readonly failure: InlineFailure | null;
  readonly setOpen: (open: boolean) => void;
  readonly setFailure: (failure: InlineFailure | null) => void;
}

export const useRemoteControlStatusUi = create<RemoteControlStatusUiState>(
  (set) => ({
    open: false,
    failure: null,
    setOpen: (open): void => {
      set(open ? { open } : { open, failure: null });
    },
    setFailure: (failure): void => {
      set({ failure });
    },
  }),
);

export function disconnectRemoteController(
  controller: Pick<RemoteControlController, 'deviceId' | 'name'>,
): Promise<void> {
  useRemoteControlStatusUi.getState().setFailure(null);
  forgetWhenGone.add(controller.deviceId);
  return useRemoteControlStore
    .getState()
    .disconnectController(controller.deviceId)
    .then(() => {
      settleConnectAnnouncements(liveControllerIds());
    })
    .catch((cause: unknown) => {
      forgetWhenGone.delete(controller.deviceId);
      const appError = toAppError(resolveClientAppError(cause));
      if (appError) {
        useRemoteControlStatusUi.setState({
          open: true,
          failure: inlineFailure(
            appError,
            `Couldn't disconnect ${controller.name}. Try again.`,
          ),
        });
      }
    });
}
