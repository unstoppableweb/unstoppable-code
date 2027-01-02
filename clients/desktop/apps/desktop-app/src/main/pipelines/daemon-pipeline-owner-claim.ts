import { randomUUID } from 'node:crypto';
import { CanopyClientError } from '@canopy/core-client';
import { canopyCancelledError } from '@canopy/core-runtime/runtime/errors';
import { otherAppCopyRunsWorkflows } from '../canopy-runtime/daemon-owner-refusal';
import { daemonLossCause } from '../canopy-runtime/electron-daemon-connection';
import {
  getDaemonOwnerSession,
  isDaemonPipelineOwnerPossible,
  isRecordedDaemonReplaced,
  onDaemonOwnerQuit,
  otherDaemonOwner,
} from '../canopy-runtime/electron-daemon-owner';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { isProcessRunning } from '../lib/process-running';
import { ensureDaemonPipelineOwnerSettlement } from './daemon-pipeline-owner';

export const DAEMON_PIPELINE_CLAIM_WAIT_MS = 5_000;

let quit: AbortController | undefined;

function quitSignal(): AbortSignal {
  if (quit) return quit.signal;
  const started = new AbortController();
  quit = started;
  onDaemonOwnerQuit(() => started.abort());
  return started.signal;
}

export async function ownsRunningDaemon(stop?: AbortSignal): Promise<boolean> {
  if (stop?.aborted || !isDaemonPipelineOwnerPossible()) return false;
  const ended = new AbortController();
  const end = (): void => ended.abort();
  const timer = setTimeout(end, DAEMON_PIPELINE_CLAIM_WAIT_MS);
  stop?.addEventListener('abort', end, { once: true });
  const unanswered = new Promise<true>((resolve) => {
    ended.signal.addEventListener('abort', () => resolve(true), { once: true });
  });
  try {
    return !(await Promise.race([
      isRecordedDaemonReplaced(ended.signal),
      unanswered,
    ]));
  } finally {
    clearTimeout(timer);
    stop?.removeEventListener('abort', end);
  }
}

function refusalOf({ reason }: { readonly reason: unknown }): Error {
  if (reason instanceof Error) return daemonLossCause(reason) ?? reason;
  return new Error('The owner session ended before it reconnected.');
}

export async function claimDaemonPipelineOwner(
  stop?: AbortSignal,
): Promise<boolean> {
  const ended = AbortSignal.any([quitSignal(), ...(stop ? [stop] : [])]);
  if (stop?.aborted) throw canopyCancelledError();
  if (ended.aborted) return false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onEnded: (() => void) | undefined;
  let unwatch: (() => void) | undefined;
  const tooLong = new Error('The claim took too long.');
  const givenUp = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(tooLong), DAEMON_PIPELINE_CLAIM_WAIT_MS);
    onEnded = (): void => reject(canopyCancelledError());
    ended.addEventListener('abort', onEnded, { once: true });
  });
  let claimed = false;
  try {
    const session = await Promise.race([getDaemonOwnerSession(), givenUp]);
    claimed = await Promise.race([ownsRunningDaemon(ended), givenUp]);
    if (!claimed && session.lease.state !== 'active') {
      const { signal, lease } = session;
      const reconnected = new Promise<void>((resolve, reject) => {
        const refused = (): void => reject(refusalOf(signal));
        if (signal.aborted || lease.state === 'failed') {
          refused();
          return;
        }
        signal.addEventListener('abort', refused, { once: true });
        const unregister = lease.register(
          `pipeline-claim:${randomUUID()}`,
          () => resolve(),
        );
        unwatch = (): void => {
          signal.removeEventListener('abort', refused);
          unregister();
        };
      });
      await Promise.race([reconnected, givenUp]);
      claimed = await Promise.race([ownsRunningDaemon(ended), givenUp]);
    }
  } catch (error) {
    if (!ended.aborted)
      logMainProcessWarn(
        'A workflow run stays in this app: the background service could not be claimed.',
        {
          reason: error === tooLong ? 'timed_out' : 'failed',
          error: error instanceof Error ? error.name : 'unknown',
          ...(error instanceof CanopyClientError && {
            kind: error.payload.kind,
            code: error.payload.code ?? null,
          }),
        },
      );
  } finally {
    clearTimeout(timer);
    unwatch?.();
    if (onEnded) ended.removeEventListener('abort', onEnded);
  }
  if (stop?.aborted) throw canopyCancelledError();
  return claimed;
}

export async function holdDaemonForAppRun(stop?: AbortSignal): Promise<void> {
  const ended = AbortSignal.any([quitSignal(), ...(stop ? [stop] : [])]);
  if (ended.aborted) return;
  const asked = performance.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let end = (): void => undefined;
  const givenUp = new Promise<false>((resolve) => {
    end = (): void => resolve(false);
    timer = setTimeout(end, DAEMON_PIPELINE_CLAIM_WAIT_MS);
    ended.addEventListener('abort', end, { once: true });
  });
  const opened = ensureDaemonPipelineOwnerSettlement().then(
    () => true,
    () => false,
  );
  const held = await Promise.race([opened, givenUp]);
  clearTimeout(timer);
  ended.removeEventListener('abort', end);
  if (held || ended.aborted) return;
  const other = otherDaemonOwner(asked);
  if (other && (other.pid === null || isProcessRunning(other.pid)))
    throw otherAppCopyRunsWorkflows(other.pid);
}
