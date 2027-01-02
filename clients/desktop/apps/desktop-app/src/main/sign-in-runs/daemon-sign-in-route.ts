import { randomUUID } from 'node:crypto';
import type { CanopyClientStreamHandle } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import { signInLaunchUnavailableError } from '@canopy/core-runtime/node/agent/sign-in';
import {
  SIGN_IN_TERMINAL_TTL_MS,
  WorkerAgentSignInCancelResultSchema,
  WorkerAgentSignInHostReplySchema,
  WorkerAgentSignInRetryVerificationResultSchema,
  WorkerAgentSignInRunResultSchema,
  type WorkerAgentSignInCancelResult,
  type WorkerAgentSignInHostReply,
  type WorkerAgentSignInHostRequest,
  type WorkerAgentSignInRetryVerificationResult,
  type WorkerAgentSignInRunParams,
  type WorkerAgentSignInRunResult,
} from '@canopy/protocol/canopy-core';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import {
  daemonOwnerLifetime,
  getDaemonPipelineOwnerClient,
  type ElectronDaemonOwnerClient,
} from '../canopy-runtime/electron-daemon-owner';
import {
  daemonSignInEntry,
  describeSignInFailure,
  peekDaemonSignInEntry,
  recordSignInStartRefusal,
  releaseDaemonSignInEntry,
  type SignInStartRefusal,
} from './daemon-sign-in-hooks';
import { runInSignInWorker } from './sign-in-worker-context';
import type {
  SignInLaunch,
  SignInLaunchOutcome,
  SignInTerminalControl,
} from './sign-in-worker-host';

export const DAEMON_SIGN_IN_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

const RUN = 'worker.agent.signIn.run' as const;
const CANCEL = 'worker.agent.signIn.cancel' as const;
const RETRY = 'worker.agent.signIn.retryVerification' as const;
const HOST_REQUESTS = 'core.agent.signInHost.requests' as const;
const WRITE = 'core.agent.signInHost.write' as const;
const RESIZE = 'core.agent.signInHost.resize' as const;
const HOST_RESPOND = 'core.agent.signInHost.respond' as const;

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

function unselectedStep(): string | undefined {
  const platform = hostPlatform();
  if (platform === null || DAEMON_SIGN_IN_PLATFORMS[platform] !== true)
    return 'route-not-selected:platform';
  if (getElectronDaemonHealth().isLatched())
    return 'route-not-selected:latched';
  return undefined;
}

export function selectDaemonSignIn(): boolean {
  return unselectedStep() === undefined;
}

function routeUnavailable(step: string, cause?: unknown): CanopyOperationError {
  const refusal: SignInStartRefusal =
    cause === undefined ? { step } : { step, cause };
  return new CanopyOperationError(
    {
      kind: 'unavailable',
      message:
        'Sign-in is unavailable because the background service is not ready.',
      retry: { kind: 'never' },
    },
    refusal,
  );
}

function isRefusal(value: unknown): value is SignInStartRefusal {
  return (
    typeof value === 'object' &&
    value !== null &&
    'step' in value &&
    typeof value.step === 'string'
  );
}

function refusalOf(error: unknown, fallback: string): SignInStartRefusal {
  if (error instanceof CanopyOperationError && isRefusal(error.runtimeCause))
    return error.runtimeCause;
  return { step: fallback, cause: error };
}

const REQUIRED_OWNER_SURFACE = [
  ['operations', RUN],
  ['operations', CANCEL],
  ['operations', RETRY],
  ['operations', HOST_RESPOND],
  ['streams', HOST_REQUESTS],
] as const;

async function ownerClient(): Promise<ElectronDaemonOwnerClient> {
  const unselected = unselectedStep();
  if (unselected !== undefined) throw routeUnavailable(unselected);
  let client: ElectronDaemonOwnerClient;
  try {
    client = await getDaemonPipelineOwnerClient();
  } catch (error) {
    throw routeUnavailable('owner-client', error);
  }
  const { manifest } = client;
  const missing = REQUIRED_OWNER_SURFACE.find(
    ([kind, name]) => !manifest.has(kind, name),
  );
  if (missing) throw routeUnavailable(`manifest-missing:${missing[1]}`);
  return client;
}

interface Subscription {
  readonly client: ElectronDaemonOwnerClient;
  stream?: CanopyClientStreamHandle<WorkerAgentSignInHostRequest, object>;
  detach?: () => void;
}

let subscription: Subscription | null = null;
let opening: Promise<void> | undefined;

function closed(ended: Subscription): void {
  if (subscription !== ended) return;
  subscription = null;
  ended.detach?.();
  ended.stream?.close();
}

async function openHost(client: ElectronDaemonOwnerClient): Promise<void> {
  if (subscription) closed(subscription);
  const lifetime = daemonOwnerLifetime();
  if (lifetime.aborted) return;
  const opened: Subscription = { client };
  subscription = opened;
  try {
    opened.stream = await client.openStream(
      HOST_REQUESTS,
      { cursor: null },
      {
        onFrame: (frame) => {
          if (subscription !== opened) return;
          if (frame.kind === 'end') closed(opened);
          else void answerRequest(opened, frame.item);
        },
      },
    );
  } catch (error) {
    if (subscription === opened) subscription = null;
    throw error;
  }
  if (subscription !== opened) {
    opened.stream.close();
    return;
  }
  const stop = (): void => closed(opened);
  client.signal.addEventListener('abort', stop, { once: true });
  lifetime.addEventListener('abort', stop, { once: true });
  opened.detach = (): void => {
    client.signal.removeEventListener('abort', stop);
    lifetime.removeEventListener('abort', stop);
  };
  if (client.signal.aborted || lifetime.aborted) stop();
}

async function ensureHost(client: ElectronDaemonOwnerClient): Promise<void> {
  const live = (): boolean =>
    subscription?.client === client &&
    subscription.stream !== undefined &&
    !client.signal.aborted;
  if (live()) return;
  opening ??= openHost(client).finally(() => {
    opening = undefined;
  });
  try {
    await opening;
  } catch (error) {
    throw routeUnavailable('host-subscribe', error);
  }
  if (!live()) throw routeUnavailable('host-not-live');
}

function refusal(
  request: WorkerAgentSignInHostRequest,
  reason: 'notStaged' | 'unavailable' | 'expired' | 'denied',
): WorkerAgentSignInHostReply {
  return {
    signInRunId: request.signInRunId,
    requestId: request.requestId,
    method: request.method,
    ok: false,
    reason,
  };
}

const NOT_LAUNCHED: SignInLaunchOutcome = {
  status: 'failed',
  exitCode: null,
  signal: null,
};

function terminalControl(
  opened: Subscription,
  signInRunId: string,
  launchRequestId: number,
  launch: AbortController,
): SignInTerminalControl {
  const { client } = opened;
  let tail = Promise.resolve();
  let pending = 0;
  let sequence = 0;
  let batch = 0;
  return (request, stillOwned, apply): Promise<void> => {
    if (pending >= 64) return Promise.resolve();
    pending++;
    const generation = batch;
    const expiresAtMs = Date.now() + SIGN_IN_TERMINAL_TTL_MS;
    const live = (): boolean => {
      const entry = peekDaemonSignInEntry(signInRunId);
      return (
        generation === batch &&
        subscription === opened &&
        entry?.launching === launch &&
        !entry.runSignal?.aborted &&
        !launch.signal.aborted &&
        !client.signal.aborted &&
        Date.now() < expiresAtMs &&
        selectDaemonSignIn() &&
        stillOwned()
      );
    };
    tail = tail
      .then(async () => {
        if (!live()) return;
        const operation = 'length' in request ? WRITE : RESIZE;
        if (!client.manifest.has('operations', operation)) return;
        const reference = randomUUID();
        const head = {
          signInRunId,
          launchRequestId,
          sequence: ++sequence,
          reference,
          expiresAtMs,
        };
        const options = {
          metadata: { deadlineAt: new Date(expiresAtMs).toISOString() },
          signal: launch.signal,
        };
        const receipt =
          'length' in request
            ? await client.instruction(
                WRITE,
                { ...head, length: request.length },
                options,
              )
            : await client.instruction(
                RESIZE,
                { ...head, cols: request.cols, rows: request.rows },
                options,
              );
        if (receipt.reference !== reference || !live()) {
          batch++;
          return;
        }
        apply();
      })
      .catch(() => {
        batch++;
      })
      .finally(() => {
        pending--;
      });
    return tail;
  };
}

async function answer(
  opened: Subscription,
  request: WorkerAgentSignInHostRequest,
): Promise<WorkerAgentSignInHostReply> {
  const head = {
    signInRunId: request.signInRunId,
    requestId: request.requestId,
  };
  const entry = peekDaemonSignInEntry(request.signInRunId);
  switch (request.method) {
    case 'launch': {
      const staged = entry?.staged;
      if (
        !entry ||
        !staged ||
        entry.launched ||
        request.params.provider !== entry.provider
      )
        return refusal(request, 'notStaged');
      entry.launched = true;
      staged.redeemed();
      const controller = new AbortController();
      entry.launching = controller;
      let outcome: SignInLaunchOutcome;
      try {
        outcome = await runInSignInWorker(
          {
            signInRunId: request.signInRunId,
            provider: request.params.provider,
          },
          () =>
            request.params.method === 'terminal'
              ? staged.launch(
                  controller.signal,
                  terminalControl(
                    opened,
                    request.signInRunId,
                    request.requestId,
                    controller,
                  ),
                )
              : staged.launch(controller.signal),
        );
      } catch {
        outcome = NOT_LAUNCHED;
      } finally {
        if (entry.launching === controller) delete entry.launching;
      }
      return {
        ...head,
        method: 'launch',
        ok: true,
        result: {
          outcome: outcome.status,
          exitCode: outcome.exitCode,
          signal: outcome.signal,
          verification: outcome.verification ?? 'none',
        },
      };
    }
    case 'verify': {
      const hooks = entry?.hooks;
      if (!hooks) return refusal(request, 'notStaged');
      let verified = false;
      try {
        verified = await hooks.verify();
      } catch {
        verified = false;
      }
      return { ...head, method: 'verify', ok: true, result: { verified } };
    }
    case 'cancel': {
      const runAborted = entry?.runSignal?.aborted === true;
      if (entry?.hooks) {
        try {
          await entry.hooks.stop({ runAborted });
        } catch {}
      } else entry?.launching?.abort();
      return { ...head, method: 'cancel', ok: true, result: {} };
    }
  }
}

async function answerRequest(
  opened: Subscription,
  request: WorkerAgentSignInHostRequest,
): Promise<void> {
  let reply: WorkerAgentSignInHostReply;
  if (Date.now() >= request.deadlineAtMs) reply = refusal(request, 'expired');
  else {
    try {
      reply = await answer(opened, request);
    } catch {
      reply = refusal(request, 'unavailable');
    }
    if (Date.now() >= request.deadlineAtMs) return;
  }
  const checked = WorkerAgentSignInHostReplySchema.safeParse(reply);
  try {
    await opened.client.instruction(HOST_RESPOND, {
      reply: checked.success ? checked.data : refusal(request, 'unavailable'),
    });
  } catch {}
}

export async function runSignInOnDaemon(
  params: WorkerAgentSignInRunParams,
  signal: AbortSignal,
  staged: { readonly launch: SignInLaunch; readonly redeemed: () => void },
): Promise<WorkerAgentSignInRunResult> {
  let client: ElectronDaemonOwnerClient;
  try {
    client = await ownerClient();
    await ensureHost(client);
  } catch (error) {
    recordSignInStartRefusal(
      params.signInRunId,
      refusalOf(error, 'owner-client'),
    );
    throw signInLaunchUnavailableError();
  }
  const entry = daemonSignInEntry(params.signInRunId);
  entry.staged = staged;
  entry.provider = params.provider;
  entry.runSignal = signal;
  try {
    const raw = await client.instruction(RUN, params, {
      metadata: { idempotencyKey: params.signInRunId },
      signal,
    });
    return WorkerAgentSignInRunResultSchema.parse(raw);
  } catch (error) {
    const failure = describeSignInFailure(error);
    recordSignInStartRefusal(params.signInRunId, {
      step: `run-rejected:${failure.code ?? failure.kind ?? failure.name}`,
      cause: error,
    });
    throw error;
  } finally {
    delete entry.staged;
    entry.launching?.abort();
    releaseDaemonSignInEntry(params.signInRunId);
  }
}

export async function cancelSignInOnDaemon(
  signInRunId: string,
): Promise<WorkerAgentSignInCancelResult> {
  const client = await ownerClient();
  const raw = await client.instruction(CANCEL, { signInRunId });
  return WorkerAgentSignInCancelResultSchema.parse(raw);
}

export async function retrySignInVerificationOnDaemon(
  signInRunId: string,
): Promise<WorkerAgentSignInRetryVerificationResult> {
  const client = await ownerClient();
  const raw = await client.instruction(RETRY, { signInRunId });
  return WorkerAgentSignInRetryVerificationResultSchema.parse(raw);
}
