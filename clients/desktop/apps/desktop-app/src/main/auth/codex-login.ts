import {
  classifyConnectionFailure,
  recordProviderConnectionFailure,
  type ConnectionFailureReason,
} from '../lib/provider-connection-events';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type {
  CodexLoginState,
  CodexLoginStartRequest,
} from '@canopy/desktop-shared/types';
import { isProviderSignInLink } from '@canopy/desktop-shared/lib/provider-sign-in-links';
import type { CodexAuthenticationSession } from '@canopy/execution-engine/node/codex-runtime';
import { getCodexRuntimeService } from '../codex/runtime-service';
import { peekObservabilityService } from '../observability';
import {
  beginCodexAccountTransition,
  nextCodexAccountCutoverGeneration,
} from './codex-account-transition';
import { agentSessionRuntime } from '@canopy/core-runtime/node/agent/session';
import { getActivePipelineExecutionHandles } from '../pipelines/pipeline-execution-registry';
import {
  commitVerifiedCodexAccount,
  checkCodexAuthStatus,
  fingerprintCodexRecoveryIdentity,
  verifiedCodexAccountStatus,
} from './provider-auth-state';
import {
  hasCodexAuthenticationGrant,
  recordCodexAuthenticationGrant,
  revokeCodexAuthenticationGrant,
} from '../lib/usage-limited-chats-registry';
import { beginSignInRun } from '../sign-in-runs/sign-in-runs';
import { assertSignInWorkerContext } from '../sign-in-runs/sign-in-worker-context';
import type { SignInLaunchOutcome } from '../sign-in-runs/sign-in-worker-host';
import {
  attachDaemonSignInHooks,
  type DaemonSignInAttemptHooks,
} from '../sign-in-runs/daemon-sign-in-hooks';

function affectedPipelines(): ReturnType<
  typeof getActivePipelineExecutionHandles
> {
  return getActivePipelineExecutionHandles().filter((handle) =>
    Object.values(handle.getState().jobs).some((job) =>
      Object.values(job.steps).some(
        (step) =>
          step.status === 'running' &&
          (step.agent_harness === 'codex' || step.agent_provider === 'codex'),
      ),
    ),
  );
}

function normalizeError(reason: unknown): Error {
  return reason instanceof Error ? reason : new Error(String(reason));
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(reason: unknown): void;
} {
  let resolve: (value: T) => void = () => undefined;
  let reject: (reason: unknown) => void = () => undefined;
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

export class CodexLoginManager {
  private state: CodexLoginState = {
    attemptId: null,
    phase: 'ready',
    activeWorkCount: 0,
  };
  private session: CodexAuthenticationSession | null = null;
  private launch: Promise<void> | null = null;
  private settling: Promise<void> | null = null;
  private releaseSessions: (() => void) | null = null;
  private browserLoginUrl: string | null = null;
  private signInRunId: string | null = null;
  private detachHooks: (() => void) | null = null;
  private cancelRequested = false;
  private pendingClose: 'cancelled' | 'failed' | null = null;
  private cancelled = false;
  private verificationEpoch = 0;
  private committing = false;
  private endUsageTransition: (() => void) | null = null;
  private abandoning: Promise<void> | null = null;
  private lastFailedAttemptId: string | null = null;
  private attemptTimedOut = false;
  private internalFailureReason: ConnectionFailureReason | null = null;
  private readonly listeners = new Set<(state: CodexLoginState) => void>();
  private enterRun: (<R>(fn: () => R) => R) | null = null;
  private attemptDone: {
    promise: Promise<SignInLaunchOutcome>;
    resolve(outcome: SignInLaunchOutcome): void;
  } | null = null;

  private inRun<R>(fn: () => Promise<R>): Promise<R> {
    return this.enterRun ? this.enterRun(fn) : fn();
  }

  onState(listener: (state: CodexLoginState) => void): () => void {
    this.listeners.add(listener);
    return (): void => {
      this.listeners.delete(listener);
    };
  }

  private publish(update: Partial<CodexLoginState>): void {
    this.state = { ...this.state, ...update };
    if (this.state.phase === 'complete') {
      this.attemptDone?.resolve({
        status:
          this.state.outcome === 'success' && this.state.account
            ? 'succeeded'
            : this.state.outcome === 'cancelled'
              ? 'cancelled'
              : 'failed',
        exitCode: null,
        signal: null,
        verification: 'none',
      });
      this.attemptDone = null;
      this.enterRun = null;
      this.signInRunId = null;
      this.detachHooks?.();
      this.detachHooks = null;
    }
    if (
      this.state.attemptId &&
      this.lastFailedAttemptId !== this.state.attemptId &&
      (this.state.phase === 'verification-failed' ||
        (this.state.phase === 'complete' &&
          (this.state.outcome === 'cancelled' ||
            this.state.outcome === 'failed')))
    ) {
      this.lastFailedAttemptId = this.state.attemptId;
      recordProviderConnectionFailure(
        'codex',
        'native_login',
        this.state.outcome === 'cancelled'
          ? 'cancelled'
          : this.attemptTimedOut
            ? 'timeout'
            : (this.internalFailureReason ?? 'authentication'),
      );
    }
    for (const listener of Array.from(this.listeners)) listener(this.state);
  }

  start(request: CodexLoginStartRequest): CodexLoginState {
    if (this.session) {
      if (this.state.phase === 'confirm' && request.confirmPause) {
        const session = this.session;
        const previousLaunch = this.launch;
        this.publish({ phase: 'pausing', method: request.method });
        this.launch = this.inRun(async (): Promise<void> => {
          await previousLaunch;
          if (this.cancelled || this.settling) return;
          await this.startLogin(session, request.method);
        });
        void this.launch.catch((error: unknown) => {
          this.failInternally(error);
        });
        return this.state;
      }
      if (
        this.state.phase === 'waiting' &&
        request.method !== this.state.method
      ) {
        const session = this.session;
        this.browserLoginUrl = null;
        this.publish({
          phase: 'pausing',
          method: request.method,
          userCode: undefined,
          verificationUrl: undefined,
        });
        this.launch = this.inRun(async (): Promise<void> => {
          await session.resetLogin();
          if (this.cancelled) return;
          await this.startLogin(session, request.method);
        });
        void this.launch.catch((error: unknown) => {
          this.failInternally(error);
        });
      }
      return this.state;
    }
    if (
      __CANOPY_E2E__ &&
      (!process.env.CODEX_EXECUTABLE ||
        !process.env.CANOPY_E2E_CODEX_STATE_PATH)
    )
      throw new Error(
        'Codex sign-in tests require an isolated provider fixture.',
      );
    const pipelines = affectedPipelines();
    const runtime = getCodexRuntimeService();
    const activeWorkCount = Math.max(
      agentSessionRuntime().getCodexAuthenticationActiveWorkCount() +
        pipelines.length,
      runtime
        .admin()
        .getResourceSnapshots()
        .reduce((count, worker) => count + worker.activeTurnCount, 0),
    );
    if (activeWorkCount > 0 && !request.confirmPause) {
      this.state = { attemptId: null, phase: 'confirm', activeWorkCount };
      return this.state;
    }
    const session = runtime.beginAuthentication();
    const attemptId = randomUUID();
    let pause: ReturnType<
      ReturnType<
        typeof agentSessionRuntime
      >['pauseCodexSessionsForAuthentication']
    >;
    try {
      pause =
        agentSessionRuntime().pauseCodexSessionsForAuthentication(attemptId);
    } catch (error) {
      void session.close().catch(() => undefined);
      throw error;
    }
    void pause.paused.catch(() => undefined);
    this.session = session;
    this.releaseSessions = pause.release;
    this.cancelled = false;
    this.cancelRequested = false;
    this.pendingClose = null;
    this.attemptTimedOut = false;
    this.internalFailureReason = null;
    this.settling = null;
    this.state = {
      attemptId,
      phase: 'pausing',
      activeWorkCount,
      method: request.method,
    };
    this.publish({});
    const attemptDone = deferred<SignInLaunchOutcome>();
    this.attemptDone = attemptDone;
    const entered = deferred<void>();
    try {
      const { signInRunId, settled } = beginSignInRun({
        provider: 'codex',
        method: request.method,
        launch: (signal) => {
          this.enterRun = AsyncLocalStorage.snapshot();
          signal.addEventListener(
            'abort',
            () => void this.finish('cancelled'),
            {
              once: true,
            },
          );
          entered.resolve();
          return attemptDone.promise;
        },
      });
      this.signInRunId = signInRunId;
      this.detachHooks = attachDaemonSignInHooks(
        signInRunId,
        this.hostHooks(signInRunId),
      );
      void settled.then((settlement) => {
        if (!settlement.ran) entered.reject(settlement.error);
        else this.runEnded(signInRunId);
      });
    } catch (error) {
      entered.reject(error);
    }
    const refused = entered.promise.then(
      () => false,
      (error: unknown) => {
        this.internalFailureReason = classifyConnectionFailure(error);
        return true;
      },
    );
    this.launch = (async (): Promise<void> => {
      if (await refused) {
        await Promise.allSettled([pause.paused]);
        await this.closeRefusedAttempt(session);
        return;
      }
      await this.inRun(async (): Promise<void> => {
        const pauses = await Promise.allSettled([
          pause.paused,
          ...pipelines.map(async (handle) => {
            if (!handle.pauseForAuthentication)
              throw new Error('An active pipeline cannot be paused safely.');
            await handle.pauseForAuthentication(attemptId);
          }),
          session.ready,
        ]);
        const failure = pauses.find((result) => result.status === 'rejected');
        if (failure?.status === 'rejected')
          throw normalizeError(failure.reason);
        if (this.cancelled) return;
        const pausedChats = pauses[0];
        const impactedCount =
          (pausedChats?.status === 'fulfilled' ? pausedChats.value : 0) +
          pipelines.length;
        if (impactedCount !== this.state.activeWorkCount)
          this.publish({ activeWorkCount: impactedCount });
        if (impactedCount > 0 && !request.confirmPause) {
          this.publish({ phase: 'confirm' });
          return;
        }
        await this.startLogin(session, request.method);
      });
    })();
    void this.launch.catch((error: unknown) => {
      this.failInternally(error);
    });
    return this.state;
  }

  private failInternally(error: unknown): void {
    if (!this.cancelled)
      this.internalFailureReason = classifyConnectionFailure(error);
    void this.finish('failed');
  }

  private untilSettled(): Promise<void> {
    return new Promise((resolve) => {
      const off = this.onState((state) => {
        if (state.phase !== 'complete' && state.phase !== 'verification-failed')
          return;
        off();
        resolve();
      });
    });
  }

  private hostHooks(signInRunId: string): DaemonSignInAttemptHooks {
    const current = (): boolean =>
      this.signInRunId === signInRunId && this.session !== null;
    return {
      verify: async (): Promise<boolean> => {
        if (!current() || this.abandoning) return false;
        if (this.state.phase !== 'verifying')
          this.publish({ phase: 'verifying', error: undefined });
        await this.inRun(() => this.verify());
        return (
          this.state.phase === 'complete' && this.state.account !== undefined
        );
      },
      stop: async ({ runAborted }): Promise<void> => {
        if (!current()) return;
        const { phase } = this.state;
        if (phase === 'verifying' || phase === 'verification-failed') {
          if (this.committing) return;
          await this.closeWithoutVerifying(
            this.pendingClose ??
              (runAborted || this.cancelRequested
                ? 'cancelled'
                : this.state.outcome === 'failed'
                  ? 'failed'
                  : 'cancelled'),
          );
          return;
        }
        const asked = runAborted || this.cancelRequested;
        if (!asked) this.attemptTimedOut = true;
        void this.finish(asked ? 'cancelled' : 'failed');
      },
    };
  }

  private runEnded(signInRunId: string): void {
    if (this.signInRunId !== signInRunId) return;
    this.signInRunId = null;
    this.detachHooks?.();
    this.detachHooks = null;
    if (!this.session || this.committing) return;
    void this.closeWithoutVerifying(
      this.pendingClose ??
        (this.state.outcome === 'cancelled' ? 'cancelled' : 'failed'),
    ).catch(() => undefined);
  }

  async cancel(): Promise<CodexLoginState> {
    return this.requestCancel('cancelled');
  }

  private async requestCancel(
    close: 'cancelled' | 'failed',
  ): Promise<CodexLoginState> {
    if (!this.session) return this.state;
    const checked =
      this.state.phase === 'verifying' ||
      this.state.phase === 'verification-failed';
    const signInRunId = this.signInRunId;
    if (!signInRunId)
      return checked
        ? this.closeWithoutVerifying(close)
        : this.finish('cancelled');
    if (this.committing) {
      await this.settling;
      return this.state;
    }
    this.cancelRequested = true;
    if (checked) this.pendingClose = close;
    const settled = this.untilSettled();
    try {
      const route = await import('../sign-in-runs/daemon-sign-in-route');
      await route.cancelSignInOnDaemon(signInRunId);
    } catch {
      if (this.session) await this.closeWithoutVerifying(close);
      return this.state;
    }
    await settled;
    return this.state;
  }

  private async startLogin(
    session: CodexAuthenticationSession,
    method: CodexLoginStartRequest['method'],
  ): Promise<void> {
    assertSignInWorkerContext('CodexLoginManager.startLogin');
    const login = await session.start(method, (result) => {
      void this.finish(result.success ? 'success' : 'failed');
    });
    if (this.cancelled || this.settling) return;
    const url =
      login.type === 'chatgpt' ? login.authUrl : login.verificationUrl;
    assertCodexLoginUrl(url);
    this.browserLoginUrl = url;
    this.publish({
      phase: 'waiting',
      userCode: login.type === 'chatgptDeviceCode' ? login.userCode : undefined,
      verificationUrl:
        login.type === 'chatgptDeviceCode' ? login.verificationUrl : undefined,
    });
  }

  async leave(): Promise<CodexLoginState> {
    if (
      this.session &&
      (this.state.phase === 'verifying' ||
        this.state.phase === 'verification-failed')
    )
      return this.state;
    return this.cancel();
  }

  async finish(
    outcome: 'success' | 'cancelled' | 'failed',
  ): Promise<CodexLoginState> {
    if (!this.session) return this.state;
    if (
      outcome === 'cancelled' &&
      !this.committing &&
      (this.state.phase === 'verifying' ||
        this.state.phase === 'verification-failed')
    ) {
      return this.closeWithoutVerifying('cancelled');
    }
    this.cancelled = true;
    this.browserLoginUrl = null;
    if (!this.settling) {
      this.endUsageTransition?.();
      this.endUsageTransition = beginCodexAccountTransition();
      try {
        peekObservabilityService()?.noteCodexAccountTransition();
      } catch {}
      this.publish({
        phase: 'verifying',
        outcome,
        userCode: undefined,
        verificationUrl: undefined,
      });
      const launched = this.attemptDone;
      if (this.signInRunId && launched) {
        this.settling = this.untilSettled();
        this.attemptDone = null;
        launched.resolve({
          status:
            outcome === 'success'
              ? 'succeeded'
              : outcome === 'cancelled'
                ? 'cancelled'
                : 'failed',
          exitCode: null,
          signal: null,
          verification: 'required',
        });
      } else this.settling = this.inRun(() => this.verify());
    }
    await this.settling;
    return this.state;
  }

  private async closeWithoutVerifying(
    outcome: 'cancelled' | 'failed',
  ): Promise<CodexLoginState> {
    if (!this.abandoning) {
      this.verificationEpoch += 1;
      this.abandoning = this.inRun(() =>
        this.abandonVerification(outcome),
      ).finally(() => {
        this.abandoning = null;
      });
    }
    this.settling = this.abandoning;
    await this.settling;
    return this.state;
  }

  async abandon(): Promise<CodexLoginState> {
    if (!this.session) return this.state;
    if (this.state.phase === 'verifying') await this.settling;
    else if (this.state.phase !== 'verification-failed') await this.cancel();
    if (!this.session || this.state.phase !== 'verification-failed')
      return this.state;
    return this.requestCancel(
      this.state.outcome === 'failed' ? 'failed' : 'cancelled',
    );
  }

  private async closeRefusedAttempt(
    session: CodexAuthenticationSession,
  ): Promise<void> {
    this.cancelled = true;
    await session.close().catch(() => undefined);
    if (this.session === session) this.session = null;
    if (this.endUsageTransition) {
      this.endUsageTransition();
      this.endUsageTransition = null;
      try {
        peekObservabilityService()?.noteCodexAccountTransition();
      } catch {}
    }
    this.releaseSessions?.();
    this.releaseSessions = null;
    this.publish({
      phase: 'complete',
      outcome: 'failed',
      userCode: undefined,
      verificationUrl: undefined,
    });
  }

  private async abandonVerification(
    outcome: 'cancelled' | 'failed',
  ): Promise<void> {
    const session = this.session;
    this.cancelled = true;
    const cutoverConfirmed = session
      ? await session.ready.then(
          () => true,
          () => false,
        )
      : false;
    try {
      if (this.state.attemptId)
        await revokeCodexAuthenticationGrant(this.state.attemptId);
      if (session) await session.close();
      await this.launch?.catch(() => undefined);
    } catch {
      this.publish({
        phase: 'verification-failed',
        error: "Couldn't finish cancelling Codex login. Try again.",
      });
      return;
    }
    if (this.session === session) this.session = null;
    if (this.endUsageTransition) {
      this.endUsageTransition();
      this.endUsageTransition = null;
      try {
        peekObservabilityService()?.noteCodexAccountTransition({
          cutoverConfirmed,
          cutoverGeneration: nextCodexAccountCutoverGeneration(),
        });
      } catch {}
    }
    this.releaseSessions?.();
    this.releaseSessions = null;
    this.publish({
      phase: 'complete',
      outcome,
      account: undefined,
      error: undefined,
      userCode: undefined,
      verificationUrl: undefined,
    });
  }

  private async verify(): Promise<void> {
    const session = this.session;
    if (!session) return;
    const epoch = ++this.verificationEpoch;
    const isCurrent = (): boolean =>
      epoch === this.verificationEpoch && this.session === session;
    try {
      await session.retireLogin();
      await this.launch?.catch(() => undefined);
      if (!isCurrent()) return;
      const response = await session.verifyAccount();
      if (!isCurrent()) return;
      const account = verifiedCodexAccountStatus(response);
      const attemptId = this.state.attemptId;
      if (!attemptId)
        throw new Error("Couldn't verify Codex authentication attempt.");
      if (this.state.activeWorkCount > 0) {
        const recoveryFingerprint = fingerprintCodexRecoveryIdentity(account);
        if (!recoveryFingerprint)
          throw new Error(
            "Couldn't verify a stable Codex account identity for recovery.",
          );
        await recordCodexAuthenticationGrant(attemptId, recoveryFingerprint);
      }
      if (!isCurrent()) return;
      const cutoverConfirmed = await session.ready.then(
        () => true,
        () => false,
      );
      await session.close();
      if (!isCurrent()) return;
      this.committing = true;
      this.endUsageTransition?.();
      this.endUsageTransition = null;
      const committedAccount = await commitVerifiedCodexAccount(account, {
        cutoverConfirmed,
      });
      this.committing = false;
      if (!isCurrent()) return;
      this.session = null;
      this.releaseSessions?.();
      this.releaseSessions = null;
      this.publish({
        phase: 'complete',
        account: committedAccount,
        error: undefined,
      });
    } catch {
      this.committing = false;
      if (!isCurrent()) return;
      this.publish({
        phase: 'verification-failed',
        error:
          "Couldn't verify Codex authentication. Retry before resuming work.",
      });
    }
  }

  private phaseNow(): CodexLoginState['phase'] {
    return this.state.phase;
  }

  async retryVerification(): Promise<CodexLoginState> {
    if (this.state.phase !== 'verification-failed' || this.abandoning)
      return this.state;
    const signInRunId = this.signInRunId;
    this.publish({ phase: 'verifying', error: undefined });
    if (!signInRunId) {
      this.settling = this.inRun(() => this.verify());
      await this.settling;
      return this.state;
    }
    const settled = this.untilSettled();
    this.settling = settled;
    try {
      const route = await import('../sign-in-runs/daemon-sign-in-route');
      await route.retrySignInVerificationOnDaemon(signInRunId);
    } catch {
      if (this.phaseNow() === 'verifying' && this.session)
        this.publish({
          phase: 'verification-failed',
          error:
            "Couldn't verify Codex authentication. Retry before resuming work.",
        });
    }
    await settled;
    return this.state;
  }

  browserUrl(): string {
    if (this.state.phase !== 'waiting' || !this.browserLoginUrl)
      throw new Error('No Codex sign-in is waiting.');
    assertCodexLoginUrl(this.browserLoginUrl);
    return this.browserLoginUrl;
  }

  async assertResumeAllowed(attemptId: string): Promise<void> {
    const account = await checkCodexAuthStatus();
    const fingerprint = fingerprintCodexRecoveryIdentity(account);
    if (!fingerprint)
      throw new Error('Verify Codex authentication before resuming this work.');
    if (!(await hasCodexAuthenticationGrant(attemptId, fingerprint)))
      throw new Error(
        'Verify the same Codex account before resuming this work.',
      );
  }
}

export function assertCodexLoginUrl(value: string): void {
  if (!isProviderSignInLink('codex', value))
    throw new Error('Codex returned an unsupported sign-in address.');
}

export const codexLoginManager = new CodexLoginManager();
