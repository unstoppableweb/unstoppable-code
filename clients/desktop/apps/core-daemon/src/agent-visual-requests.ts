import {
  CanopyOperationError,
  canopyCancelledError,
  canopyCapabilityUnavailableError,
} from '@canopy/core-runtime';
import type { AgentHostRequestBroker } from '@canopy/core-runtime/node/agent/host-requests';
import { VISUAL_PREVIEW_LIMITS } from '@canopy/execution-engine/lib/visual-preview-limits';
import type {
  WorkerAgentHostResult,
  WorkerVisualPageParams,
  WorkerVisualPageResult,
} from '@canopy/protocol/canopy-core';
import { interfaceRequestRefused } from './agent-interface-requests';

export type DaemonVisualRenderer = (
  page: WorkerVisualPageParams,
  signal: AbortSignal,
) => Promise<WorkerVisualPageResult>;

type VisualBroker = Pick<
  AgentHostRequestBroker,
  'ownerSubscribed' | 'onOwnerLost' | 'raise'
>;

const ANSWER_GRACE_MS = 5_000;
const HUNG_APP_MS = 600_000;
const IN_FLIGHT_MAX =
  VISUAL_PREVIEW_LIMITS.maxConcurrent + VISUAL_PREVIEW_LIMITS.maxWaiters;

export const DAEMON_VISUAL_UNANSWERED =
  "The app didn't answer in time, so the page wasn't drawn. Try again.";

const busy = (mode: WorkerVisualPageParams['mode']): WorkerVisualPageResult =>
  mode === 'measure'
    ? { mode, status: 'busy', heights: [] }
    : {
        mode,
        status: 'busy',
        image: null,
        contentHeight: 0,
        capturedHeight: 0,
        console: [],
        cspViolations: [],
        blockedRequests: [],
        omitted: { console: 0, cspViolations: 0, blockedRequests: 0 },
        timing: {
          queuedMs: 0,
          loadMs: 0,
          settleMs: 0,
          captureMs: 0,
          totalMs: 0,
        },
      };

const noApp = (): CanopyOperationError =>
  canopyCapabilityUnavailableError(
    "The app isn't open, so the page can't be drawn.",
  );

const waitMsOf = (page: WorkerVisualPageParams): number =>
  (page.mode === 'measure'
    ? page.deadlineMs
    : VISUAL_PREVIEW_LIMITS.deadlineMs) + ANSWER_GRACE_MS;

function aborted(signal: AbortSignal): {
  readonly wait: Promise<never>;
  readonly stop: () => void;
} {
  let stop = (): void => undefined;
  const wait = new Promise<never>((_resolve, reject) => {
    const abort = (): void => reject(canopyCancelledError());
    signal.addEventListener('abort', abort, { once: true });
    stop = (): void => signal.removeEventListener('abort', abort);
  });
  return { wait, stop };
}

export function createDaemonVisualRenderer(
  broker: VisualBroker,
): DaemonVisualRenderer {
  let inFlight = 0;

  const send = (
    page: WorkerVisualPageParams,
  ): Promise<WorkerAgentHostResult> => {
    inFlight += 1;
    const lost = new AbortController();
    let held = true;
    let unsubscribe = (): void => undefined;
    const free = (): void => {
      if (!held) return;
      held = false;
      inFlight -= 1;
      unsubscribe();
    };
    unsubscribe = broker.onOwnerLost(() => {
      lost.abort();
      free();
    });
    return broker
      .raise({ kind: 'owner.visual.render', page }, lost.signal, {
        deadlineMs: HUNG_APP_MS,
        outlastsBroker: true,
      })
      .then(
        (result) => {
          free();
          return result;
        },
        (error: unknown) => {
          if (lost.signal.aborted) throw noApp();
          if (error instanceof CanopyOperationError) free();
          throw error;
        },
      );
  };

  return async (page, signal) => {
    if (signal.aborted) throw canopyCancelledError();
    if (!broker.ownerSubscribed()) throw noApp();
    if (inFlight >= IN_FLIGHT_MAX) return busy(page.mode);
    const waited = AbortSignal.timeout(waitMsOf(page));
    const gaveUp = aborted(AbortSignal.any([signal, waited]));
    try {
      const result = await Promise.race([send(page), gaveUp.wait]);
      if (result.status === 'visual.rendered' && result.page.mode === page.mode)
        return result.page;
      throw interfaceRequestRefused(
        result.status === 'failure' ? result.message : DAEMON_VISUAL_UNANSWERED,
      );
    } catch (error) {
      if (signal.aborted) throw canopyCancelledError();
      if (waited.aborted)
        throw interfaceRequestRefused(DAEMON_VISUAL_UNANSWERED);
      if (error instanceof CanopyOperationError) throw error;
      throw interfaceRequestRefused(DAEMON_VISUAL_UNANSWERED, error);
    } finally {
      gaveUp.stop();
    }
  };
}
