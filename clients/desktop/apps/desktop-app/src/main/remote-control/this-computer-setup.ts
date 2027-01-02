import {
  isMessagingChannelId,
  type MessagingChannelId,
} from '@canopy/protocol/messaging-channels';
import {
  MESSAGING_THIS_COMPUTER_SETUP_FAILURES,
  MESSAGING_DESKTOP_REMOTE_ID_PATTERN,
  MESSAGING_DESKTOP_SETUP_PATH,
  MESSAGING_DESKTOP_SETUP_PREPARE_PATH,
  type MessagingDesktopSetupTarget,
} from '@canopy/protocol/messaging-channels/desktop-setup';
import { isDeviceRelayInstallId } from '@canopy/protocol/device-relay';
import type {
  MessagingThisComputerSetupFailure,
  MessagingThisComputerSetupResult,
} from '@canopy/desktop-shared/types';
import {
  CanopyCloudClientError,
  requestCanopyCloudJson,
  type CanopyCloudCredentialContext,
} from '../canopy-cloud/client';

export { MESSAGING_DESKTOP_SETUP_PATH, MESSAGING_DESKTOP_SETUP_PREPARE_PATH };

export const THIS_COMPUTER_SETUP_DEADLINE_MS = 2 * 60_000;
export const THIS_COMPUTER_ACCEPTING_WAIT_MS = 15_000;
const PREPARE_TIMEOUT_MS = 20_000;
const SETUP_TIMEOUT_MS = 75_000;

const DEVICE_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

export const THIS_COMPUTER_SETUP_WEB_REFUSALS: readonly MessagingThisComputerSetupFailure[] =
  MESSAGING_THIS_COMPUTER_SETUP_FAILURES.filter(
    (reason) => reason !== 'signed_out',
  );

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export interface PostJsonOptions {
  credentialContext: CanopyCloudCredentialContext;
  timeoutMs: number;
  signal: AbortSignal;
}

export interface ThisComputerSetupDeps {
  channelEnabled(channel: MessagingDesktopSetupTarget): boolean;
  signedInCredentials(): Promise<CanopyCloudCredentialContext | null>;
  relayDeviceId(): Promise<string>;
  installId(): Promise<string>;
  rememberRelayInstall(deviceId: string): Promise<void>;
  postJson(
    path: string,
    body: unknown,
    options: PostJsonOptions,
  ): Promise<unknown>;
  armExpectedPairing(controllerDeviceId: string): { clear(): void } | null;
  hasHostedController(): boolean;
  enableChannelListening(channel: MessagingChannelId): Promise<void>;
  setAllowIncoming(allow: true): Promise<unknown>;
  waitUntilAcceptingRemoteControl(
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<boolean>;
  now?: () => number;
  deadlineMs?: number;
  log?: (message: string, context?: unknown) => void;
}

export type SetupStep<T, F extends string> =
  | { ok: true; value: T }
  | { ok: false; reason: F };

export function refused<F extends string>(reason: F): { ok: false; reason: F } {
  return { ok: false, reason };
}

class DeadlineError extends Error {
  constructor() {
    super('This computer setup deadline passed.');
    this.name = 'DeadlineError';
  }
}

function webRefusalCode(error: unknown): string | undefined {
  if (!(error instanceof CanopyCloudClientError)) return undefined;
  return error.serverCode ?? error.serverReason;
}

const DEVICE_NOT_FOUND = 'device_not_found';

export function refusalFromError<F extends string>(
  error: unknown,
  known: readonly F[],
): F | MessagingThisComputerSetupFailure {
  if (error instanceof DeadlineError) return 'timeout';
  if (!(error instanceof CanopyCloudClientError)) return 'failed';
  if (error.code === 'network-error') return 'failed';
  const code = webRefusalCode(error);
  const match = known.find((reason) => reason === code);
  if (match !== undefined) return match;
  if (code === DEVICE_NOT_FOUND) return 'forbidden';
  if (error.status === 401 || error.status === 403) return 'forbidden';
  return 'failed';
}

export function refusalFromBody<F extends string>(
  body: Record<string, unknown>,
  known: readonly F[],
): F | 'failed' {
  const code = body.code ?? body.error ?? body.reason;
  return known.find((reason) => reason === code) ?? 'failed';
}

export interface ThisComputerSetupContext {
  readonly channel: MessagingDesktopSetupTarget;
  readonly remoteId: string;
  readonly deviceId: string;
  readonly installId: string;
  readonly credentials: CanopyCloudCredentialContext;
  post(path: string, body: unknown, timeoutMs: number): Promise<unknown>;
  throwIfAborted(): void;
}

export type ThisComputerSetupFinish<T, F extends string> = (
  context: ThisComputerSetupContext,
) => Promise<SetupStep<T, F | MessagingThisComputerSetupFailure>>;

let queue: Promise<unknown> = Promise.resolve();

export function createThisComputerSetupRunner<R>(): (
  key: string,
  start: () => Promise<R>,
) => Promise<R> {
  const joinable = new Map<string, Promise<R>>();
  return (key, start) => {
    const joined = joinable.get(key);
    if (joined !== undefined) return joined;
    const run = queue.then(start, start).finally(() => {
      if (joinable.get(key) === run) joinable.delete(key);
    });
    joinable.set(key, run);
    queue = run.catch(() => undefined);
    return run;
  };
}

export function runThisComputerSetup<T, F extends string>(
  channel: MessagingDesktopSetupTarget,
  deps: ThisComputerSetupDeps,
  finish: ThisComputerSetupFinish<T, F>,
): Promise<SetupStep<T, F | MessagingThisComputerSetupFailure>> {
  return runWithDeadline(channel, deps, finish);
}

const runPrepare =
  createThisComputerSetupRunner<MessagingThisComputerSetupResult>();

export function prepareThisComputerForChannel(
  channel: MessagingDesktopSetupTarget,
  deps: ThisComputerSetupDeps,
): Promise<MessagingThisComputerSetupResult> {
  return runPrepare(channel, async () => {
    const result = await runThisComputerSetup<
      string,
      MessagingThisComputerSetupFailure
    >(channel, deps, (context) =>
      Promise.resolve({ ok: true, value: context.remoteId }),
    );
    return result.ok ? { ok: true, remoteId: result.value } : result;
  });
}

async function runWithDeadline<T, F extends string>(
  channel: MessagingDesktopSetupTarget,
  deps: ThisComputerSetupDeps,
  finish: ThisComputerSetupFinish<T, F>,
): Promise<SetupStep<T, F | MessagingThisComputerSetupFailure>> {
  const controller = new AbortController();
  const expectation: { current: { clear(): void } | null } = {
    current: null,
  };
  let deadlineTimer: ReturnType<typeof setTimeout> | null = null;
  const deadline = new Promise<{ ok: false; reason: 'timeout' }>((resolve) => {
    deadlineTimer = setTimeout(() => {
      controller.abort();
      resolve(refused('timeout'));
    }, deps.deadlineMs ?? THIS_COMPUTER_SETUP_DEADLINE_MS);
    deadlineTimer.unref?.();
  });
  try {
    const result = await Promise.race([
      runSteps(channel, deps, controller.signal, finish, (armed) => {
        expectation.current = armed;
      }),
      deadline,
    ]);
    if (!result.ok) {
      deps.log?.('This computer setup did not finish', {
        channel,
        reason: result.reason,
      });
    }
    return result;
  } catch (error) {
    const reason = refusalFromError(error, THIS_COMPUTER_SETUP_WEB_REFUSALS);
    deps.log?.('This computer setup did not finish', { channel, reason });
    return refused(reason);
  } finally {
    if (deadlineTimer !== null) clearTimeout(deadlineTimer);
    controller.abort();
    expectation.current?.clear();
  }
}

async function runSteps<T, F extends string>(
  channel: MessagingDesktopSetupTarget,
  deps: ThisComputerSetupDeps,
  signal: AbortSignal,
  finish: ThisComputerSetupFinish<T, F>,
  onArmed: (armed: { clear(): void }) => void,
): Promise<SetupStep<T, F | MessagingThisComputerSetupFailure>> {
  const now = deps.now ?? Date.now;
  const startedAt = now();
  const deadlineMs = deps.deadlineMs ?? THIS_COMPUTER_SETUP_DEADLINE_MS;
  const remaining = (): number => Math.max(0, startedAt + deadlineMs - now());
  const throwIfAborted = (): void => {
    if (signal.aborted) throw new DeadlineError();
  };
  const known = THIS_COMPUTER_SETUP_WEB_REFUSALS;

  if (!deps.channelEnabled(channel)) return refused('not_enabled');
  const credentials = await deps.signedInCredentials();
  if (!credentials?.account?.id || credentials.apiKey.trim().length === 0) {
    return refused('signed_out');
  }
  const deviceId = await deps.relayDeviceId();
  const rawInstallId = await deps.installId().catch(() => null);
  if (!isDeviceRelayInstallId(rawInstallId)) return refused('failed');
  const installId = rawInstallId.toLowerCase();
  throwIfAborted();

  const post = (
    path: string,
    body: unknown,
    timeoutMs: number,
  ): Promise<unknown> =>
    deps.postJson(path, body, {
      credentialContext: credentials,
      timeoutMs: Math.max(1, Math.min(timeoutMs, remaining())),
      signal,
    });

  let deviceUnknown = false;
  const prepare = async (): Promise<
    SetupStep<string, MessagingThisComputerSetupFailure>
  > => {
    deviceUnknown = false;
    try {
      const body = await post(
        MESSAGING_DESKTOP_SETUP_PREPARE_PATH,
        { channel, deviceId, installId },
        PREPARE_TIMEOUT_MS,
      );
      if (!isRecord(body)) return refused('failed');
      const controllerDeviceId = body.controllerDeviceId;
      if (
        typeof controllerDeviceId !== 'string' ||
        !DEVICE_ID_PATTERN.test(controllerDeviceId)
      ) {
        return refused(refusalFromBody(body, known));
      }
      return { ok: true, value: controllerDeviceId };
    } catch (error) {
      throwIfAborted();
      deviceUnknown = webRefusalCode(error) === DEVICE_NOT_FOUND;
      return refused(refusalFromError(error, known));
    }
  };
  let prepared = await prepare();
  if (!prepared.ok && deviceUnknown) {
    const remembered = await deps
      .rememberRelayInstall(deviceId)
      .then(() => true)
      .catch(() => false);
    throwIfAborted();
    if (remembered) prepared = await prepare();
  }
  if (!prepared.ok) return prepared;

  throwIfAborted();
  const armed = deps.armExpectedPairing(prepared.value);
  if (!armed) return refused('signed_out');
  onArmed(armed);

  if (isMessagingChannelId(channel)) {
    await deps.enableChannelListening(channel);
    throwIfAborted();
  }
  await deps.setAllowIncoming(true);
  throwIfAborted();
  await deps.waitUntilAcceptingRemoteControl(
    Math.min(THIS_COMPUTER_ACCEPTING_WAIT_MS, remaining()),
    signal,
  );
  throwIfAborted();

  const setUp = async (): Promise<
    SetupStep<string, MessagingThisComputerSetupFailure>
  > => {
    try {
      const body = await post(
        MESSAGING_DESKTOP_SETUP_PATH,
        { channel, deviceId, installId, repair: !deps.hasHostedController() },
        SETUP_TIMEOUT_MS,
      );
      if (!isRecord(body)) return refused('failed');
      const remoteId = body.remoteId;
      if (
        typeof remoteId !== 'string' ||
        !MESSAGING_DESKTOP_REMOTE_ID_PATTERN.test(remoteId)
      ) {
        return refused(refusalFromBody(body, known));
      }
      return { ok: true, value: remoteId };
    } catch (error) {
      throwIfAborted();
      return refused(refusalFromError(error, known));
    }
  };
  let paired = await setUp();
  if (!paired.ok && paired.reason === 'offline' && remaining() > 0) {
    await deps.waitUntilAcceptingRemoteControl(
      Math.min(THIS_COMPUTER_ACCEPTING_WAIT_MS, remaining()),
      signal,
    );
    throwIfAborted();
    paired = await setUp();
  }
  if (!paired.ok) return paired;
  throwIfAborted();

  return finish({
    channel,
    remoteId: paired.value,
    deviceId,
    installId,
    credentials,
    post,
    throwIfAborted,
  });
}

export function postCanopyCloudJson(
  path: string,
  body: unknown,
  options: PostJsonOptions,
): Promise<unknown> {
  return requestCanopyCloudJson<unknown>(path, {
    method: 'POST',
    body: JSON.stringify(body),
    credentialContext: options.credentialContext,
    timeoutMs: Math.max(1, options.timeoutMs),
    signal: options.signal,
  });
}
