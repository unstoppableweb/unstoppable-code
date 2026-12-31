import {
  recordProviderConnectionFailure,
  classifyConnectionFailure,
  withProviderConnectionAttempt,
} from '../lib/provider-connection-events';
import type { BrowserWindow, WebContents } from 'electron';
import {
  IPC_CHANNELS,
  type AuthTerminalResizeRequest,
  type AuthTerminalStartRequest,
  type AuthTerminalStartResponse,
  type AuthTerminalStopRequest,
  type AuthTerminalWriteRequest,
  type AuthTerminalProvider,
} from '@canopy/desktop-shared/types';
import {
  SIGN_IN_TERMINAL_MAX_LENGTH,
  SIGN_IN_TERMINAL_MAX_DIMENSION,
} from '@canopy/protocol/canopy-core';
import { sendToWindow, type SendableBrowserWindow } from '../lib/window-send';
import {
  getActiveSignInTerminalSessionId,
  controlSignInTerminal,
  revokeSignInTerminalInput,
  setSignInTerminalEventSender,
  startSignInTerminal,
  stopSignInTerminal,
} from '../sign-in-runs/sign-in-runs';
import { registerIpcHandler } from './register';
import { resolveRemoteBridgeSender } from '../remote-control/host/bridge-window';
import {
  OPENCODE_SETUP_RUNNING_MESSAGE,
  SIGN_IN_ALREADY_RUNNING_MESSAGE,
  openCodeSetupHeldByAnother,
  setOpenCodeSignInOwnerCheck,
} from './sign-in-owner-guard';
import type { ManagedOpenCodeRuntime } from '../opencode/connection';
import {
  checkClaudeAuthStatusObserved,
  checkCodexAuthStatusObserved,
} from '../auth/provider-auth-state';

async function refreshProviderAfterAuthTerminalExit(
  provider: AuthTerminalProvider,
  exitCode: number | null,
  signal: string | null,
): Promise<void> {
  const cancelled = exitCode === null || (signal !== null && signal !== '0');
  const succeeded = exitCode === 0 && !cancelled;
  if (provider === 'antigravity') {
    const models = await import('../antigravity/models');
    models.invalidateAntigravityModels();
    return;
  }
  if (provider === 'opencode') {
    if (succeeded) {
      const connection = await import('../opencode/connection');
      await connection.revokeOpenCodeRuntimes();
      void connection
        .refreshOpenCodeAccounts(undefined, 'in_app')
        .catch(() => undefined);
    } else
      recordProviderConnectionFailure(
        'opencode',
        'native_login',
        cancelled ? 'cancelled' : 'authentication',
      );
    return;
  }
  if (provider === 'claude') {
    if (!succeeded) {
      recordProviderConnectionFailure(
        'claude',
        'native_login',
        cancelled ? 'cancelled' : 'authentication',
      );
    }
    const status = await checkClaudeAuthStatusObserved('auth-terminal-exit', {
      forceAuthenticatedInvalidation: succeeded,
    });
    if (succeeded && (!status.authenticated || status.probeFailed))
      recordProviderConnectionFailure(
        'claude',
        'native_login',
        status.probeFailed ? 'other' : 'authentication',
      );
    return;
  }
  if (provider === 'codex') {
    await checkCodexAuthStatusObserved('auth-terminal-exit', {
      forceAuthenticatedInvalidation: succeeded,
      prepareExplicitTransitionBeforeProbe: succeeded,
    });
  }
}

const REMOTE_SIGN_IN_DEADLINE_MS = 660_000;
const REMOTE_ANTIGRAVITY_SETUP_DEADLINE_MS = 35 * 60_000;

function validDimension(value: number): boolean {
  return (
    Number.isInteger(value) &&
    value > 0 &&
    value <= SIGN_IN_TERMINAL_MAX_DIMENSION
  );
}

export function registerAuthTerminalHandlers(
  getWindow: () => BrowserWindow | null,
): void {
  const openCodeSessions = new Map<string, () => Promise<void>>();
  const remoteSessions = new Map<string, () => void>();
  const remoteOwners = new Map<string, WebContents>();
  const bindRemoteSignIn = (
    sender: WebContents,
    sessionId: string,
    timeoutMs: number,
  ): void => {
    remoteSessions.get(sessionId)?.();
    remoteOwners.set(sessionId, sender);
    const stop = (): void => {
      release();
      stopSignInTerminal(sessionId);
    };
    const deadline = setTimeout(stop, timeoutMs);
    const release = (): void => {
      clearTimeout(deadline);
      sender.removeListener('destroyed', stop);
      remoteSessions.delete(sessionId);
    };
    remoteSessions.set(sessionId, release);
    sender.once('destroyed', stop);
  };
  const stopIfBridgeGone = (sender: WebContents, sessionId: string): void => {
    if (!sender.isDestroyed()) return;
    remoteSessions.get(sessionId)?.();
    stopSignInTerminal(sessionId);
  };
  const starting = new Map<
    symbol,
    { sender: WebContents; provider: unknown }
  >();
  const wouldPreemptAnotherOwner = (sender: WebContents): boolean => {
    const active = getActiveSignInTerminalSessionId();
    if (active !== null && remoteOwners.get(active) !== sender) return true;
    return Array.from(starting.values()).some(
      (other) => other.sender !== sender && !other.sender.isDestroyed(),
    );
  };
  const assertMayStart = (sender: WebContents, token: symbol): void => {
    if (resolveRemoteBridgeSender(sender) === null) return;
    if (sender.isDestroyed())
      throw new Error('The other computer is no longer connected.');
    const ownPending = Array.from(starting.entries()).some(
      ([other, start]) => other !== token && start.sender === sender,
    );
    if (ownPending || wouldPreemptAnotherOwner(sender))
      throw new Error(SIGN_IN_ALREADY_RUNNING_MESSAGE);
  };
  setOpenCodeSignInOwnerCheck((sender) => {
    const active = getActiveSignInTerminalSessionId();
    if (
      active !== null &&
      openCodeSessions.has(active) &&
      remoteOwners.get(active) !== sender
    )
      return true;
    return Array.from(starting.values()).some(
      (other) =>
        other.provider === 'opencode' &&
        other.sender !== sender &&
        !other.sender.isDestroyed(),
    );
  });
  const assertSessionWriter = (
    sender: WebContents,
    sessionId: string,
  ): void => {
    const owner = remoteOwners.get(sessionId);
    if (owner ? owner !== sender : resolveRemoteBridgeSender(sender) !== null)
      throw new Error('This sign-in belongs to another window.');
  };
  const windowFor = (
    channel: string,
    sessionId: string,
  ): SendableBrowserWindow | null => {
    const owner = remoteOwners.get(sessionId);
    if (channel === IPC_CHANNELS.authTerminalExit)
      remoteOwners.delete(sessionId);
    return owner
      ? { isDestroyed: () => owner.isDestroyed(), webContents: owner }
      : getWindow();
  };
  setSignInTerminalEventSender((channel, payload): void => {
    const target = windowFor(channel, payload.sessionId);
    if (channel === IPC_CHANNELS.authTerminalExit)
      remoteSessions.get(payload.sessionId)?.();
    if (channel === IPC_CHANNELS.authTerminalExit && 'provider' in payload) {
      if (payload.provider === 'opencode') {
        const release = openCodeSessions.get(payload.sessionId);
        void (async (): Promise<void> => {
          await release?.();
          await refreshProviderAfterAuthTerminalExit(
            payload.provider,
            payload.exitCode,
            payload.signal,
          );
        })()
          .catch(() => undefined)
          .finally(() => sendToWindow(target, channel, payload));
        return;
      }
      if (
        payload.exitCode !== 0 ||
        (payload.signal !== null && payload.signal !== '0') ||
        (payload.provider !== 'codex' && payload.provider !== 'antigravity')
      ) {
        sendToWindow(target, channel, payload);
        void refreshProviderAfterAuthTerminalExit(
          payload.provider,
          payload.exitCode,
          payload.signal,
        ).catch(() => undefined);
        return;
      }
      void refreshProviderAfterAuthTerminalExit(
        payload.provider,
        payload.exitCode,
        payload.signal,
      )
        .catch(() => undefined)
        .finally(() => sendToWindow(target, channel, payload));
      return;
    }
    sendToWindow(target, channel, payload);
  });

  registerIpcHandler<[AuthTerminalStartRequest], AuthTerminalStartResponse>(
    IPC_CHANNELS.authTerminalStart,
    async (event, request): Promise<AuthTerminalStartResponse> => {
      const provider: unknown = request.provider;
      const remote = resolveRemoteBridgeSender(event.sender) !== null;
      const bound: { sessionId?: string } = {};
      const startToken = Symbol('auth-terminal start');
      const remoteStart = remote
        ? {
            remote,
            onSessionId: (sessionId: string): void => {
              bound.sessionId = sessionId;
              bindRemoteSignIn(
                event.sender,
                sessionId,
                provider === 'antigravity'
                  ? REMOTE_ANTIGRAVITY_SETUP_DEADLINE_MS
                  : REMOTE_SIGN_IN_DEADLINE_MS,
              );
            },
            onPasteCodeReady: (sessionId: string): void => {
              if (remoteSessions.has(sessionId))
                bindRemoteSignIn(
                  event.sender,
                  sessionId,
                  REMOTE_SIGN_IN_DEADLINE_MS,
                );
            },
          }
        : {};
      try {
        if (provider === 'codex')
          throw new Error('Use the managed Codex sign-in flow.');
        if (
          provider !== 'claude' &&
          provider !== 'github' &&
          provider !== 'opencode' &&
          provider !== 'antigravity'
        ) {
          throw new Error(
            `Invalid auth-terminal provider: ${String(provider)}`,
          );
        }
        if (provider === 'opencode' && openCodeSetupHeldByAnother(event.sender))
          throw new Error(OPENCODE_SETUP_RUNNING_MESSAGE);
        assertMayStart(event.sender, startToken);
        starting.set(startToken, { sender: event.sender, provider });
        if (provider === 'opencode') {
          const controller = new AbortController();
          const timeout = setTimeout(
            () =>
              controller.abort(
                new DOMException(
                  'OpenCode verification timed out.',
                  'TimeoutError',
                ),
              ),
            60_000,
          );
          const abandon = (): void =>
            controller.abort(
              new DOMException(
                'The other computer is no longer connected.',
                'AbortError',
              ),
            );
          if (remote) event.sender.once('destroyed', abandon);
          const runtime = await withProviderConnectionAttempt(
            'opencode',
            'native_login',
            controller.signal,
            async (): Promise<ManagedOpenCodeRuntime> => {
              try {
                return await (
                  await import('../opencode/connection')
                ).openManagedOpenCodeRuntime({
                  signal: controller.signal,
                  requireEnabled: false,
                });
              } finally {
                clearTimeout(timeout);
                event.sender.removeListener('destroyed', abandon);
              }
            },
          );
          try {
            assertMayStart(event.sender, startToken);
          } catch (error) {
            await runtime.close();
            throw error;
          }
          try {
            runtime.signal.throwIfAborted();
            const { sessionId } = await startSignInTerminal({
              provider,
              cols: request.cols,
              rows: request.rows,
              owner: event.sender,
              verifiedOpenCodeExecutable: runtime.executable,
              ...remoteStart,
            });
            const stop = (): void => stopSignInTerminal(sessionId);
            const release = (): Promise<void> => {
              openCodeSessions.delete(sessionId);
              runtime.signal.removeEventListener('abort', stop);
              return runtime.close();
            };
            openCodeSessions.set(sessionId, release);
            if (remote) stopIfBridgeGone(event.sender, sessionId);
            runtime.signal.addEventListener('abort', stop, { once: true });
            if (getActiveSignInTerminalSessionId() !== sessionId)
              await release();
            else if (runtime.signal.aborted) stop();
            return { sessionId };
          } catch (error) {
            recordProviderConnectionFailure(
              'opencode',
              'native_login',
              classifyConnectionFailure(error, runtime.signal),
            );
            await runtime.close();
            throw error;
          }
        }
        const startNow = (): Promise<string> =>
          startSignInTerminal({
            owner: event.sender,
            provider,
            cols: request.cols,
            rows: request.rows,
            ...remoteStart,
          }).then((started) => started.sessionId);
        const sessionId =
          provider === 'claude'
            ? await withProviderConnectionAttempt(
                'claude',
                'native_login',
                undefined,
                startNow,
              )
            : await startNow();
        if (remote) stopIfBridgeGone(event.sender, sessionId);
        return { sessionId };
      } catch (error) {
        if (bound.sessionId !== undefined) {
          remoteSessions.get(bound.sessionId)?.();
          remoteOwners.delete(bound.sessionId);
        }
        throw error;
      } finally {
        starting.delete(startToken);
      }
    },
  );

  const writer =
    (sender: WebContents, sessionId: string): (() => boolean) =>
    () => {
      if (sender.isDestroyed()) return false;
      assertSessionWriter(sender, sessionId);
      return true;
    };

  registerIpcHandler<[AuthTerminalWriteRequest], void>(
    IPC_CHANNELS.authTerminalWrite,
    async (event, request): Promise<void> => {
      if (typeof request.data !== 'string')
        throw new Error('Invalid sign-in input.');
      if (request.data.length > SIGN_IN_TERMINAL_MAX_LENGTH)
        throw new Error('Sign-in input is too long.');
      assertSessionWriter(event.sender, request.sessionId);
      if (!request.data.length) return;
      await controlSignInTerminal(
        request.sessionId,
        event.sender,
        writer(event.sender, request.sessionId),
        { data: request.data },
      );
    },
  );

  registerIpcHandler<[AuthTerminalResizeRequest], void>(
    IPC_CHANNELS.authTerminalResize,
    async (event, request): Promise<void> => {
      assertSessionWriter(event.sender, request.sessionId);
      if (!validDimension(request.cols) || !validDimension(request.rows))
        return;
      await controlSignInTerminal(
        request.sessionId,
        event.sender,
        writer(event.sender, request.sessionId),
        { cols: request.cols, rows: request.rows },
      );
    },
  );

  registerIpcHandler<[AuthTerminalStopRequest], void>(
    IPC_CHANNELS.authTerminalStop,
    async (event, request): Promise<void> => {
      assertSessionWriter(event.sender, request.sessionId);
      revokeSignInTerminalInput(request.sessionId);
      try {
        const route = await import('../sign-in-runs/daemon-sign-in-route');
        await route.cancelSignInOnDaemon(request.sessionId);
      } catch {
        stopSignInTerminal(request.sessionId);
      }
    },
  );
}
