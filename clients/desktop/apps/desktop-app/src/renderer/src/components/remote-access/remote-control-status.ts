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

/**
 * Who is controlling this computer, as one sentence: the account menu's
 * Remote Control item announces it beside its connected dot. A hosted agents
 * root works here with limits, so it is not said to control it, and a count
 * that includes one says the devices are connected instead.
 */
export function remoteControlStatusSentence(
  controllers: readonly Pick<RemoteControlController, 'name' | 'kind'>[],
): string {
  const [only] = controllers;
  if (controllers.length === 1 && only) {
    // The hosted kind's label is plural ("Agents").
    return only.kind === 'hosted'
      ? `${deviceKindLabel('hosted')} are working on this computer`
      : `${only.name} is controlling this computer`;
  }
  return controllers.some((controller) => controller.kind === 'hosted')
    ? `${controllers.length} devices are connected to this computer`
    : `${controllers.length} devices are controlling this computer`;
}

/**
 * The personal devices this window has announced since it loaded. Module
 * state, so a remount does not announce a device again and a reconnect (a
 * phone coming back from the background) stays quiet until the window
 * reloads. A Disconnect pressed in this window re-arms the announcement; a
 * device re-paired with the same id is not announced again, since pairing
 * already took an Allow here.
 */
const announcedThisLaunch = new Set<string>();
/**
 * Devices disconnected from this window whose sessions may still be closing.
 * Main can answer Disconnect with a snapshot taken before the session's close
 * runs, so the device is forgotten only once it has left the live list;
 * forgetting it at once would announce it again on the next broadcast.
 * Whichever sees it gone first settles it: the toast's effect or the
 * Disconnect itself. A Disconnect that fails drops the mark, even in the
 * rare case where main ended the session before failing to answer.
 */
const forgetWhenGone = new Set<string>();

/**
 * Re-arms the announcement of each disconnected device that is no longer
 * live. Call it with the live device ids before claiming announcements.
 */
export function settleConnectAnnouncements(
  liveDeviceIds: ReadonlySet<string>,
): void {
  for (const deviceId of forgetWhenGone) {
    if (liveDeviceIds.has(deviceId)) continue;
    forgetWhenGone.delete(deviceId);
    announcedThisLaunch.delete(deviceId);
  }
}

/** Records the device's announcement; false when it was already made. */
export function claimConnectAnnouncement(deviceId: string): boolean {
  if (announcedThisLaunch.has(deviceId)) return false;
  announcedThisLaunch.add(deviceId);
  return true;
}

/**
 * The devices controlling this computer right now. Empty in a window that
 * shows another computer: only this computer's own windows report on it.
 */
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

/** The devices controlling this computer right now; see the selector. */
export function useLiveRemoteControllers(): readonly RemoteControlController[] {
  return useRemoteControlStore(useShallow(selectLiveControllers));
}

interface RemoteControlStatusUiState {
  /** The connected-devices dialog is open. */
  readonly open: boolean;
  /** The last Disconnect that failed, shown in the dialog. */
  readonly failure: InlineFailure | null;
  /** Opens or closes the dialog; closing clears its failure. */
  readonly setOpen: (open: boolean) => void;
  readonly setFailure: (failure: InlineFailure | null) => void;
}

/**
 * The connected-devices dialog's state, shared by the account menu (which
 * opens it), the dialog, and the connect toast: a Disconnect that fails from
 * the toast opens the dialog with the error, since the toast closes once
 * its action settles.
 */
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

/**
 * Ends a controller's session; a device that comes back afterwards is
 * announced again. A failure opens the connected-devices dialog
 * with the error, wherever Disconnect was pressed, so a session that is still live is
 * never reported as ended. A cancellation is not a failure: `toAppError`
 * returns nothing for it, and nothing is shown.
 */
export function disconnectRemoteController(
  controller: Pick<RemoteControlController, 'deviceId' | 'name'>,
): Promise<void> {
  useRemoteControlStatusUi.getState().setFailure(null);
  // Marked before the call: the reply may already show the device gone, and
  // the toast's effect can see that before this promise settles.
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
          // Names the device: the dialog lists every connected one.
          failure: inlineFailure(
            appError,
            `Couldn't disconnect ${controller.name}. Try again.`,
          ),
        });
      }
    });
}
