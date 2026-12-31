import { randomUUID } from 'node:crypto';
import {
  CanopyOperationError,
  canopyPermissionDeniedError,
  defineRuntimeModule,
  type CanopyHandlerContext,
  type RuntimeModule,
} from '@canopy/core-runtime';
import type { CodexDeviceLogin } from '@canopy/core-runtime/node/catalog/codex-admin-client';
import {
  CORE_PROVIDER_SIGN_IN_INSTRUCTION_DEFINITIONS,
  CORE_PROVIDER_SIGN_IN_QUERY_DEFINITIONS,
  CoreProviderSignInStartResultSchema,
  type CORE_PROVIDER_SIGN_IN_ERROR_CODES,
  type CoreProviderAuthStatus,
  type CoreProviderSignInGetResult,
  type CoreProviderSignInStartParams,
  type CoreProviderSignInStartResult,
  type CoreProviderSignInState,
} from '@canopy/protocol/canopy-core';

export const PROVIDER_SIGN_IN_TTL_MS = 15 * 60_000;

export interface DaemonProviderSignInOptions {
  readonly login: (signal: AbortSignal) => Promise<CodexDeviceLogin>;
  readonly readAccount: () => Promise<CoreProviderAuthStatus>;
  readonly onVerified: (status: CoreProviderAuthStatus) => void;
  readonly desktopConnected: () => boolean;
  readonly credentialHome: () => string | null;
  readonly now?: () => number;
  readonly ttlMs?: number;
}

export interface DaemonProviderSignIn {
  readonly module: RuntimeModule;
  readonly leaseEnded: (leaseId: string) => void;
}

interface Attempt {
  readonly leaseId: string;
  readonly controller: AbortController;
  state: CoreProviderSignInState;
  timer?: ReturnType<typeof setTimeout>;
}

function refused(
  kind: CanopyOperationError['payload']['kind'],
  code: (typeof CORE_PROVIDER_SIGN_IN_ERROR_CODES)[number],
  message: string,
): CanopyOperationError {
  return new CanopyOperationError({
    kind,
    code,
    message,
    retry: { kind: 'never' },
  });
}

const accountHeld = (): CanopyOperationError =>
  refused(
    'failed_precondition',
    'core.providerAuth.accountHeld',
    'Codex is already logged in.',
  );
const desktopConnected = (): CanopyOperationError =>
  refused(
    'failed_precondition',
    'core.providerAuth.desktopConnected',
    'The desktop app is open. Log in to Codex there.',
  );
const busy = (): CanopyOperationError =>
  refused(
    'conflict',
    'core.providerAuth.signInBusy',
    'Another Codex login is waiting. Finish or stop it first.',
  );
const notFound = (): CanopyOperationError =>
  refused(
    'not_found',
    'core.providerAuth.signInNotFound',
    'This login has ended. Start a new one.',
  );
const unavailable = (): CanopyOperationError =>
  refused(
    'unavailable',
    'core.providerAuth.signInUnavailable',
    "Codex couldn't start a login. Check the internet connection, then try again.",
  );

function cliLease(context: CanopyHandlerContext): string {
  const leaseId = context.lease?.leaseId;
  if (leaseId === undefined || context.caller.interfaceKind !== 'cli')
    throw canopyPermissionDeniedError();
  return leaseId;
}

function codexLoginAddress(value: string): string | null {
  if (!URL.canParse(value)) return null;
  const url = new URL(value);
  return url.origin === 'https://auth.openai.com' &&
    url.username === '' &&
    url.password === ''
    ? url.href
    : null;
}

const pending = ({ state }: Attempt): boolean =>
  state === 'waiting' || state === 'checking';

export function createDaemonProviderSignIn(
  options: DaemonProviderSignInOptions,
): DaemonProviderSignIn {
  const now = options.now ?? Date.now;
  const ttlMs = options.ttlMs ?? PROVIDER_SIGN_IN_TTL_MS;
  const attempts = new Map<string, Attempt>();

  function end(attemptId: string, attempt: Attempt): void {
    attempts.delete(attemptId);
    clearTimeout(attempt.timer);
    attempt.controller.abort();
  }

  function leaseEnded(leaseId: string): void {
    for (const [attemptId, attempt] of attempts)
      if (attempt.leaseId === leaseId) end(attemptId, attempt);
  }

  async function follow(
    attempt: Attempt,
    login: CodexDeviceLogin,
  ): Promise<void> {
    const saved = await login.completed;
    clearTimeout(attempt.timer);
    if (saved) attempt.state = 'checking';
    await login.stop();
    if (!saved) {
      if (attempt.state === 'waiting') attempt.state = 'failed';
      return;
    }
    try {
      const status = await options.readAccount();
      if (status.authenticated) options.onVerified(status);
      attempt.state = status.authenticated ? 'succeeded' : 'unconfirmed';
    } catch {
      attempt.state = 'unconfirmed';
    }
  }

  async function start(
    params: CoreProviderSignInStartParams,
    context: CanopyHandlerContext,
  ): Promise<CoreProviderSignInStartResult> {
    const leaseId = cliLease(context);
    if (options.desktopConnected()) throw desktopConnected();
    leaseEnded(leaseId);
    if ([...attempts.values()].some(pending)) throw busy();
    const attemptId = randomUUID();
    const controller = new AbortController();
    const attempt: Attempt = { leaseId, controller, state: 'waiting' };
    attempts.set(attemptId, attempt);
    try {
      if (
        params.replace !== true &&
        (await options.readAccount()).authenticated
      )
        throw accountHeld();
      if (controller.signal.aborted) throw notFound();
      const login = await options.login(controller.signal);
      if (controller.signal.aborted) {
        await login.stop();
        throw notFound();
      }
      const started = CoreProviderSignInStartResultSchema.safeParse({
        attemptId,
        verificationUrl: codexLoginAddress(login.verificationUrl),
        userCode: login.userCode,
        expiresAt: new Date(now() + ttlMs).toISOString(),
        credentialHome: options.credentialHome(),
      });
      if (!started.success) {
        await login.stop();
        throw unavailable();
      }
      attempt.timer = setTimeout(() => {
        attempt.state = 'expired';
        controller.abort();
      }, ttlMs);
      attempt.timer.unref();
      void follow(attempt, login);
      return started.data;
    } catch (error) {
      end(attemptId, attempt);
      throw error instanceof CanopyOperationError ? error : unavailable();
    }
  }

  function get(
    params: { readonly attemptId: string },
    context: CanopyHandlerContext,
  ): Promise<CoreProviderSignInGetResult> {
    const leaseId = cliLease(context);
    const attempt = attempts.get(params.attemptId);
    if (attempt?.leaseId !== leaseId) throw notFound();
    return Promise.resolve({ state: attempt.state });
  }

  const module = defineRuntimeModule({
    name: 'core.providerAuth.signIn',
    plane: 'core',
    services: [
      {
        name: 'daemon.providerAuth.signIn',
        plane: 'core',
        required: false,
        stop: {
          4: (): Promise<void> => {
            for (const [attemptId, attempt] of attempts)
              end(attemptId, attempt);
            return Promise.resolve();
          },
        },
      },
    ],
    definitions: {
      queries: CORE_PROVIDER_SIGN_IN_QUERY_DEFINITIONS,
      instructions: CORE_PROVIDER_SIGN_IN_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: { 'core.providerAuth.signIn.get': get },
      instructions: { 'core.providerAuth.signIn.start': start },
      streams: {},
    },
  });
  return { module, leaseEnded };
}
