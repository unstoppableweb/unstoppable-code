import { classifyError } from '@canopy/protocol/app-errors/classification';

export const STOP_ANSWER_MS = 14_000;

export const STOP_END_READ_MS = 10_000;

export const STOP_ASK_LIMIT = { ms: 20_000 };

export class MainHostedStopUnconfirmedError extends Error {
  constructor(agentStopped: boolean) {
    super(
      agentStopped
        ? "Couldn't save this stop yet. The agent has stopped, and this chat stays busy until the stop is saved."
        : "Couldn't stop the agent yet. This chat stays busy until it stops.",
    );
    this.name = 'MainHostedStopUnconfirmedError';
    classifyError(this, 'external.service_unavailable');
  }
}

export async function answerStopInTime<T>(
  stop: Promise<T>,
  agentStopped: () => boolean = () => true,
  limitMs = STOP_ANSWER_MS,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new MainHostedStopUnconfirmedError(agentStopped())),
      limitMs,
    );
  });
  try {
    return await Promise.race([stop, late]);
  } finally {
    clearTimeout(timer);
  }
}
