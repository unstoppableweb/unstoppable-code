// ---------------------------------------------------------------------------
// Set this computer up for a messaging channel (CAN-7606, generalized from
// Connect Slack for every channel).
//
// Every connection that sends work to this computer (Slack, Telegram, a
// webhook token, and the next one) needs it paired for agents, accepting
// Remote Control and listening for that channel. One user action does it,
// before the channel's own step:
// 1. Re-checks the channel's flag and a signed-in, non-guest account, and
//    captures its credential. Off (always in a local-only build) refuses
//    before any network call.
// 2. `prepare`: the web checks the channel is offered, proves this
//    computer's relay device is the account's and runs the hosted admission
//    check, and answers with the account's hosted root relay device. A
//    refusal here changes nothing on this computer.
// 3. Arms the pairing expectation for that root device (two minutes, single
//    use, this account), so the hosted pairing the web is about to start is
//    approved with no prompt.
// 4. Turns on listening for this channel alone (never for Bot triggers,
//    CAN-10271: a setup target, not a channel) and Allow incoming, waits up
//    to 15 s for the relay to list this computer as accepting Remote
//    Control, then asks the web to pair (when it isn't yet, or when this
//    computer holds no hosted controller) and answers with this computer's
//    agent remote id. Retries once on `offline`, inside the deadline.
// 5. The channel's own step, if it has one, with the expectation still
//    armed and inside the same deadline (Slack: its connect intent and the
//    signed-in browser).
//
// One run at a time across every channel, since there is one expectation: a
// second call for the same run joins it, any other waits its turn. One
// 2-minute deadline per run, and the expectation is cleared on every exit.
// A failure after step 4 leaves listening and Allow incoming on, as the
// switch itself does.
//
// Both web calls are user-initiated `cloud-client` calls through
// `requestCanopyCloudJson`, authenticated with this computer's own `csk_`
// key.
// ---------------------------------------------------------------------------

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

/** The whole run, the life of the pairing expectation. */
export const THIS_COMPUTER_SETUP_DEADLINE_MS = 2 * 60_000;
/** Longest wait for the relay to list this computer as accepting control. */
export const THIS_COMPUTER_ACCEPTING_WAIT_MS = 15_000;
const PREPARE_TIMEOUT_MS = 20_000;
/** Above the route's own 60-second pairing bound. */
const SETUP_TIMEOUT_MS = 75_000;

const DEVICE_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/** The web's refusals a setup reports as they are: all but `signed_out`. */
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

/** What a setup needs from main; injected so tests drive it directly. */
export interface ThisComputerSetupDeps {
  /** The channel's (or Bot triggers') flag as this computer reads it. */
  channelEnabled(channel: MessagingDesktopSetupTarget): boolean;
  /** The signed-in, non-guest account's credential, or null. */
  signedInCredentials(): Promise<CanopyCloudCredentialContext | null>;
  /** This computer's relay device ID (creates the key on first use). */
  relayDeviceId(): Promise<string>;
  /** This install's ID, as the relay token request sends it. */
  installId(): Promise<string>;
  /**
   * Mints a relay token for this device, which records the install's relay
   * device on the web. Used once when `prepare` can't yet prove ownership.
   */
  rememberRelayInstall(deviceId: string): Promise<void>;
  /** POSTs JSON to the web with the captured credential. */
  postJson(
    path: string,
    body: unknown,
    options: PostJsonOptions,
  ): Promise<unknown>;
  armExpectedPairing(controllerDeviceId: string): { clear(): void } | null;
  hasHostedController(): boolean;
  /** Saves listening for this one channel on. */
  enableChannelListening(channel: MessagingChannelId): Promise<void>;
  setAllowIncoming(allow: true): Promise<unknown>;
  waitUntilAcceptingRemoteControl(
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<boolean>;
  now?: () => number;
  /** Shortens the overall deadline; tests only. */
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

/**
 * The web's refusal code: the routes answer `{ error, code }`, and the cloud
 * client keeps `code` as `serverCode`.
 */
function webRefusalCode(error: unknown): string | undefined {
  if (!(error instanceof CanopyCloudClientError)) return undefined;
  return error.serverCode ?? error.serverReason;
}

/** The web's answer when this install's relay device isn't on record. */
const DEVICE_NOT_FOUND = 'device_not_found';

/**
 * The web's typed refusal from an error response, among `known`, or
 * `failed`.
 */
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
  // This computer's relay device is not this account's, as far as the web
  // knows; `unauthorized` is a missing or revoked key.
  if (code === DEVICE_NOT_FOUND) return 'forbidden';
  if (error.status === 401 || error.status === 403) return 'forbidden';
  return 'failed';
}

/** The web's typed refusal from a 2xx body that carries one. */
export function refusalFromBody<F extends string>(
  body: Record<string, unknown>,
  known: readonly F[],
): F | 'failed' {
  const code = body.code ?? body.error ?? body.reason;
  return known.find((reason) => reason === code) ?? 'failed';
}

/** What a channel's own step gets once this computer is set up. */
export interface ThisComputerSetupContext {
  readonly channel: MessagingDesktopSetupTarget;
  /** This computer's agent remote id, paired for agents. */
  readonly remoteId: string;
  readonly deviceId: string;
  readonly installId: string;
  readonly credentials: CanopyCloudCredentialContext;
  /** POSTs with the captured credential, bounded by the run's deadline. */
  post(path: string, body: unknown, timeoutMs: number): Promise<unknown>;
  /** Throws once the deadline passed, so the run ends `timeout`. */
  throwIfAborted(): void;
}

/** A channel's own step after setup; never called when setup refused. */
export type ThisComputerSetupFinish<T, F extends string> = (
  context: ThisComputerSetupContext,
) => Promise<SetupStep<T, F | MessagingThisComputerSetupFailure>>;

// One run at a time: the service holds one expectation.
let queue: Promise<unknown> = Promise.resolve();

/**
 * A setup entry point's single flight: a call with the key of its run in
 * progress or waiting joins it; any other run, from any entry point, waits
 * for the one before it.
 */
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

/**
 * Runs one setup for `channel`, then its `finish` step, inside one deadline.
 * Callers serialize it through {@link createThisComputerSetupRunner}. Never
 * rejects.
 */
export function runThisComputerSetup<T, F extends string>(
  channel: MessagingDesktopSetupTarget,
  deps: ThisComputerSetupDeps,
  finish: ThisComputerSetupFinish<T, F>,
): Promise<SetupStep<T, F | MessagingThisComputerSetupFailure>> {
  return runWithDeadline(channel, deps, finish);
}

const runPrepare =
  createThisComputerSetupRunner<MessagingThisComputerSetupResult>();

/**
 * Sets this computer up for `channel` and answers its agent remote id. A
 * call for a channel already being set up joins that run.
 */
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
    // Cleared on every exit, success included: a pairing that completed
    // already consumed it, and nothing else may use it.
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

  // 1. Gate and account, before any network call.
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

  // 2. Prepare: ownership and admission, nothing changed here yet.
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
    // The web learns this install's relay device when it mints a relay
    // token; a computer that never started the relay under this account
    // has no record yet. Mint one (nothing local changes) and ask again.
    const remembered = await deps
      .rememberRelayInstall(deviceId)
      .then(() => true)
      .catch(() => false);
    throwIfAborted();
    if (remembered) prepared = await prepare();
  }
  if (!prepared.ok) return prepared;

  // 3. Arm the expectation before anything can start the pairing. A run the
  // deadline already ended has cleared its expectation and must not arm one
  // nobody clears (the arm and its hand-off are synchronous).
  throwIfAborted();
  const armed = deps.armExpectedPairing(prepared.value);
  if (!armed) return refused('signed_out');
  onArmed(armed);

  // 4. This channel's listening and Allow incoming on, then pair. Each step
  // stops once the deadline passed, so nothing turns on after a timeout.
  // Bot triggers listens for no channel: its deliveries are their own
  // first-party client.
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

  // 5. The channel's own step, with the expectation still armed.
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

/** The production `postJson`: `requestCanopyCloudJson` (POST, not retried). */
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
