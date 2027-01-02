import type { BrowserWindow, WebContents } from 'electron';
import {
  IPC_CHANNELS,
  type CodexLoginCancelRequest,
  type CodexLoginStartRequest,
  type CodexLoginState,
} from '@canopy/desktop-shared/types';
import { codexLoginManager } from '../auth/codex-login';
import { sendToWindow, type SendableBrowserWindow } from '../lib/window-send';
import { openExternalGuarded } from '../lib/open-external';
import { registerIpcHandler } from './register';
import { resolveRemoteBridgeSender } from '../remote-control/host/bridge-window';

const ALREADY_RUNNING: CodexLoginState = {
  attemptId: null,
  phase: 'ready',
  activeWorkCount: 0,
  refusal: 'already-running',
};

function withoutSignInSecrets(state: CodexLoginState): CodexLoginState {
  const shared = { ...state };
  delete shared.userCode;
  delete shared.verificationUrl;
  return shared;
}

export function registerCodexLoginHandlers(
  getWindow: () => BrowserWindow | null,
): void {
  const isRemoteBridge = (sender: WebContents): boolean =>
    resolveRemoteBridgeSender(sender) !== null;
  const observedSenders = new WeakSet<WebContents>();
  let attemptOwner: WebContents | null = null;
  let abandonedAfterFailure: string | null = null;
  const cancelling = new Set<WebContents>();
  const isAppWindow = (sender: WebContents): boolean =>
    sender === getWindow()?.webContents;
  const adoptOrphanedAttempt = (sender: WebContents): void => {
    if (
      attemptOwner !== null &&
      attemptOwner.isDestroyed() &&
      !cancelling.has(attemptOwner) &&
      isAppWindow(sender)
    )
      attemptOwner = sender;
  };
  const requireAttemptOwner = (sender: WebContents): void => {
    adoptOrphanedAttempt(sender);
    if (
      sender !== attemptOwner ||
      (!isAppWindow(sender) && !isRemoteBridge(sender))
    )
      throw new Error(
        'Codex sign-in command requires the owning desktop window.',
      );
  };
  codexLoginManager.onState((state) => {
    const owner = attemptOwner;
    if (state.phase === 'complete' && (!owner || !cancelling.has(owner)))
      attemptOwner = null;
    const abandonFailed =
      owner !== null &&
      !isAppWindow(owner) &&
      state.phase === 'verification-failed' &&
      state.outcome !== 'success' &&
      state.activeWorkCount === 0 &&
      state.attemptId !== null &&
      abandonedAfterFailure !== state.attemptId;
    const appWindow = getWindow();
    const deliveries: [SendableBrowserWindow | null, CodexLoginState][] =
      owner && !isAppWindow(owner)
        ? [
            [
              { isDestroyed: () => owner.isDestroyed(), webContents: owner },
              state,
            ],
            [appWindow, withoutSignInSecrets(state)],
          ]
        : [[appWindow, state]];
    for (const [target, delivered] of deliveries)
      sendToWindow(target, IPC_CHANNELS.codexLoginState, delivered);
    if (abandonFailed) {
      abandonedAfterFailure = state.attemptId;
      void codexLoginManager.abandon().catch(() => undefined);
    }
  });
  registerIpcHandler<[CodexLoginStartRequest], CodexLoginState>(
    IPC_CHANNELS.codexLoginStart,
    (event, request) => {
      if (
        !request ||
        typeof request.confirmPause !== 'boolean' ||
        (request.method !== 'chatgpt' && request.method !== 'chatgptDeviceCode')
      )
        throw new Error('Invalid Codex sign-in request.');
      if (!isAppWindow(event.sender)) {
        if (!isRemoteBridge(event.sender))
          throw new Error('Codex sign-in requires the desktop window.');
        if (request.method !== 'chatgptDeviceCode')
          throw new Error(
            'Sign in to Codex with a device code from another computer.',
          );
      }
      adoptOrphanedAttempt(event.sender);
      if (attemptOwner && attemptOwner !== event.sender) return ALREADY_RUNNING;
      const sender = event.sender;
      if (!observedSenders.has(sender)) {
        observedSenders.add(sender);
        sender.once('destroyed', () => {
          if (attemptOwner !== sender) return;
          cancelling.add(sender);
          void codexLoginManager
            .abandon()
            .then((settled) => {
              if (
                attemptOwner === sender &&
                (settled.phase === 'complete' || settled.attemptId === null)
              )
                attemptOwner = null;
            })
            .catch(() => undefined)
            .finally(() => {
              cancelling.delete(sender);
            });
        });
      }
      const previous = attemptOwner;
      attemptOwner = sender;
      let state: CodexLoginState;
      try {
        state = codexLoginManager.start(request);
      } catch (error) {
        attemptOwner = previous;
        throw error;
      }
      if (!state.attemptId) attemptOwner = previous;
      return state;
    },
  );
  registerIpcHandler<[CodexLoginCancelRequest | undefined], CodexLoginState>(
    IPC_CHANNELS.codexLoginCancel,
    async (event, request) => {
      if (
        request !== undefined &&
        (request === null ||
          typeof request !== 'object' ||
          (request.leaving !== undefined &&
            typeof request.leaving !== 'boolean'))
      )
        throw new Error('Invalid Codex sign-in cancel request.');
      requireAttemptOwner(event.sender);
      if (request?.leaving === true && isAppWindow(event.sender))
        return codexLoginManager.leave();
      return isAppWindow(event.sender)
        ? codexLoginManager.cancel()
        : codexLoginManager.abandon();
    },
  );
  registerIpcHandler<[], CodexLoginState>(
    IPC_CHANNELS.codexLoginRetryVerification,
    async (event) => {
      requireAttemptOwner(event.sender);
      return codexLoginManager.retryVerification();
    },
  );
  registerIpcHandler<[], void>(
    IPC_CHANNELS.codexLoginOpenBrowser,
    async (event) => {
      requireAttemptOwner(event.sender);
      if (!isAppWindow(event.sender))
        throw new Error('Open the sign-in page on the computer you are using.');
      const url = codexLoginManager.browserUrl();
      if (__CANOPY_E2E__) return;
      await openExternalGuarded(url);
    },
  );
}
