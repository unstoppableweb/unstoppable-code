import type { InputRecorder } from '../frames/input-recorder';
import type { ActionLaneContext } from './action-lane';

export async function holdInputRecorder(options: {
  arm: () => Promise<InputRecorder | undefined>;
  lane: ActionLaneContext;
  isDispatched: () => boolean;
}): Promise<InputRecorder | undefined> {
  const { lane } = options;
  let held: InputRecorder | undefined;
  let abandoned = false;
  let disposed = false;
  const dispose = async (): Promise<void> => {
    if (!held || disposed) return;
    disposed = true;
    const completion = held.dispose();
    await (options.isDispatched() ? lane.trackCommand(completion) : completion);
  };
  lane.registerCleanup(async (): Promise<void> => {
    abandoned = true;
    await dispose();
  });
  const arming = Promise.resolve()
    .then(() => options.arm())
    .catch(() => undefined);
  void arming.then(async (recorder): Promise<void> => {
    if (!recorder) return;
    held = recorder;
    if (lane.signal.aborted || abandoned)
      await dispose().catch(() => undefined);
  });
  const recorder = await arming;
  held = recorder;
  return recorder;
}
