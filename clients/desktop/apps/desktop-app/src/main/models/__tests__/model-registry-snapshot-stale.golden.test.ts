// Golden (CAN-8417): a model registry change sends desktop:session-snapshot-stale,
// the desktop session snapshot's stale push. The snapshot carries this
// computer's provider availability and model catalog, and a paired main window
// or web Remote Control rereads it only on that push, so a newly connected
// Cursor shows in their pickers at once. A broadcast that changes neither, such
// as the sign-in dialog's 2-second registry probe, sends no push.
import { beginCopilotAvailabilityProbe } from '../../copilot/runtime-availability';
import {
  cancelDesktopSessionSnapshotInvalidation,
  subscribeDesktopSessionSnapshotInvalidation,
} from '../../services/desktop-session-snapshot-invalidation';
import {
  broadcastModelRegistryUpdated,
  setModelRegistryBroadcastHandler,
} from '../model-registry';

describe('model registry changes stale the desktop session snapshot', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    setModelRegistryBroadcastHandler(undefined);
    cancelDesktopSessionSnapshotInvalidation();
    jest.useRealTimers();
  });

  it('sends desktop:session-snapshot-stale once per change, with or without a window, and not for an unchanged broadcast', () => {
    const stale = jest.fn();
    subscribeDesktopSessionSnapshotInvalidation(stale);

    // No window has registered a broadcast handler yet: controllers still
    // need the push.
    broadcastModelRegistryUpdated();
    jest.advanceTimersByTime(100);
    expect(stale).toHaveBeenCalledTimes(1);

    // Repeated probes that change nothing still reach the windows, but
    // rebuild no snapshot, however far apart they are.
    const windows = jest.fn();
    setModelRegistryBroadcastHandler(windows);
    for (let probe = 0; probe < 3; probe += 1) {
      broadcastModelRegistryUpdated();
      jest.advanceTimersByTime(2_000);
    }
    expect(windows).toHaveBeenCalledTimes(3);
    expect(stale).toHaveBeenCalledTimes(1);

    // A runtime connecting changes the snapshot's availability.
    beginCopilotAvailabilityProbe()(true);
    broadcastModelRegistryUpdated();
    broadcastModelRegistryUpdated();
    jest.advanceTimersByTime(100);
    expect(stale).toHaveBeenCalledTimes(2);
  });
});
