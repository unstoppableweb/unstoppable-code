import {
  SERVICE_LAST_GOOD_AFTER_MS,
  type ServiceReadyRecord,
} from '@canopy/core-runtime/node/service/last-good';

const RETRY_MS = 30_000;

export interface ServiceLastGoodRecorder {
  readonly stop: () => Promise<void>;
}

export function recordLastGoodWhenFree(ports: {
  readonly record: () => Promise<ServiceReadyRecord>;
  readonly report: (message: string) => void;
  readonly afterMs?: number;
  readonly retryMs?: number;
}): ServiceLastGoodRecorder {
  let timer: NodeJS.Timeout | undefined;
  let running = Promise.resolve();
  let stopped = false;
  let reported: string | undefined;
  const attemptIn = (ms: number): void => {
    timer = setTimeout(() => {
      running = attempt();
    }, ms);
    timer.unref();
  };
  const attempt = async (): Promise<void> => {
    try {
      if ((await ports.record()) !== 'busy') return;
    } catch (error) {
      const detail = String(error);
      if (detail !== reported)
        ports.report(
          `${JSON.stringify({ level: 'warn', message: "Couldn't record this version of the background service as working. Trying again until it works or the service stops.", details: { error: detail } })}\n`,
        );
      reported = detail;
    }
    if (!stopped) attemptIn(ports.retryMs ?? RETRY_MS);
  };
  attemptIn(ports.afterMs ?? SERVICE_LAST_GOOD_AFTER_MS);
  return {
    stop: async (): Promise<void> => {
      stopped = true;
      clearTimeout(timer);
      await running;
    },
  };
}

export async function stopWithoutRecording<T>(
  recorder: ServiceLastGoodRecorder | undefined,
  stop: () => Promise<T>,
): Promise<T> {
  const recordingEnded = recorder?.stop();
  try {
    return await stop();
  } finally {
    await recordingEnded;
  }
}
