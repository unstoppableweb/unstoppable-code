import type { ServiceReadyRecord } from '@canopy/core-runtime/node/service/last-good';

const RETRY_MS = 30_000;

export interface ServiceLastGoodRecorder {
  readonly stop: () => Promise<void>;
}

export function recordLastGoodWhenFree(ports: {
  readonly record: () => Promise<ServiceReadyRecord>;
  readonly report: (message: string) => void;
  readonly retryMs?: number;
}): ServiceLastGoodRecorder {
  let retry: NodeJS.Timeout | undefined;
  let stopped = false;
  const attempt = async (): Promise<void> => {
    try {
      if ((await ports.record()) !== 'busy' || stopped) return;
      retry = setTimeout(() => {
        running = attempt();
      }, ports.retryMs ?? RETRY_MS);
      retry.unref();
    } catch (error) {
      ports.report(
        `${JSON.stringify({ level: 'warn', message: "Couldn't record this version of the background service as working.", details: { error: String(error) } })}\n`,
      );
    }
  };
  let running = attempt();
  return {
    stop: async (): Promise<void> => {
      stopped = true;
      clearTimeout(retry);
      await running;
    },
  };
}
