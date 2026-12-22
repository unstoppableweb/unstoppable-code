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

/**
 * One desktop-owned attempt. Credential material never crosses IPC.
 *
 * CAN-9909 codex-login flip: core-daemon owns the attempt
 * (`worker.agent.signIn.run`, through `core.signIn.run` and the sign-in
 * worker host): its 10-minute launch window, its account checks, Cancel and
 * Retry. This manager keeps the provider session and every credential, and
 * answers the daemon's sign-in host requests through the hooks it attaches
 * for the run: the provider step ends at `launch` with `verification:
 * 'required'`, the check and commit run on `verify`, and `stop` ends the step
 * or closes the attempt. Cancel and Retry go to the daemon
 * (`worker.agent.signIn.cancel` / `.retryVerification`); when the daemon no
 * longer holds the attempt, it is closed here without a verified account.
 */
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
  /** The daemon run that owns this attempt, while it is open. */
  private signInRunId: string | null = null;
  private detachHooks: (() => void) | null = null;
  /** The owner asked the daemon to cancel (not its window closing). */
  private cancelRequested = false;
  /** How a daemon stop closes a checked attempt (cancel or abandon). */
  private pendingClose: 'cancelled' | 'failed' | null = null;
  private cancelled = false;
  private verificationEpoch = 0;
  private committing = false;
  private endUsageTransition: (() => void) | null = null;
  private abandoning: Promise<void> | null = null;
  private lastFailedAttemptId: string | null = null;
  private attemptTimedOut = false;
  /** Set when the attempt failed inside Canopy rather than at the provider. */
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
      // Closed before its provider step ended (refused, or closed here):
      // nothing is left for the daemon to check.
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
      // Verification and abandonment can publish several terminal states for
      // one attempt. Classify its merged outcome and report only the first.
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
    // No await between the final preflight and admission reservation.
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
    // The daemon's launch window replaces desktop's 10-minute timer: its
    // stop reaches `stop` below, which fails the attempt as timed out.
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
      // Attached before the daemon can ask: the run is dispatched later.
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

  /** Classify before finishing, so an internal failure is not "authentication". */
  private failInternally(error: unknown): void {
    // A rejection after the attempt already finished (provider result, cancel
    // or timeout) is a consequence of that outcome, not its cause.
    if (!this.cancelled)
      this.internalFailureReason = classifyConnectionFailure(error);
    void this.finish('failed');
  }

  /** Resolves at the next settled state: complete, or a failed check. */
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

  /** What this attempt answers for the daemon's sign-in host requests. */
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
          // A commit under way finishes; the daemon reads it as verified.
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
        // The provider step runs, or waits to: end it. A stop nobody here
        // asked for is the daemon's launch window closing.
        const asked = runAborted || this.cancelRequested;
        if (!asked) this.attemptTimedOut = true;
        void this.finish(asked ? 'cancelled' : 'failed');
      },
    };
  }

  /**
   * The daemon run settled. An attempt still open here was ended without
   * this manager (its owner channel went away, or an answer was lost): fail
   * closed and close it without a verified account.
   */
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

  /**
   * Cancel through the daemon, which owns the attempt. While the provider
   * step runs, the daemon stops it and still checks the account; once a
   * check is under way or failed, it ends the attempt. When the daemon no
   * longer holds the attempt, it is closed here without a verified account.
   */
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
      // The device-code page is the same for everyone and carries no secret,
      // so a computer controlling this one can open it itself. The browser
      // method's URL carries this attempt's PKCE state and a callback on this
      // computer, so it is never published.
      verificationUrl:
        login.type === 'chatgptDeviceCode' ? login.verificationUrl : undefined,
    });
  }

  /**
   * The owning window is leaving the attempt, not cancelling it: one already
   * checking its account, or holding a failed check, is left as it is (the
   * check settles, or waits for Retry), since cancelling would abandon a
   * sign-in that may have worked. Anything earlier is cancelled.
   */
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
      // The dedicated worker can replace the account without notifying the
      // shared connection. Fence before verification and grant recording, on
      // every outcome: a cancel, failure or abandonment can race the worker
      // saving the new account, so the previous account's usage must not be
      // served meanwhile (CAN-9909). Verification or abandonment ends it.
      this.endUsageTransition?.();
      this.endUsageTransition = beginCodexAccountTransition();
      try {
        peekObservabilityService()?.noteCodexAccountTransition();
      } catch {
        // A failing observability listener must not strand managed sign-in.
      }
      this.publish({
        phase: 'verifying',
        outcome,
        userCode: undefined,
        verificationUrl: undefined,
      });
      const launched = this.attemptDone;
      if (this.signInRunId && launched) {
        // The provider step ended: the daemon checks the account next and
        // asks for it over `verify`, whatever the step's outcome.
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

  /**
   * Cancels the in-flight probe, rather than joining the promise it is
   * trying to cancel, and closes the attempt. A late probe must not publish
   * an account or grant.
   */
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

  /**
   * Ends an attempt nobody is left to finish: the window that owns it went
   * away, or a remote attempt ended. It is checked like a cancel first, so a
   * signed-in account still grants the work the attempt paused. When that
   * check fails, as on a signed-out host, the attempt is closed without a
   * verified account instead of staying open, keeping a `failed` outcome
   * (its code expired or it timed out). Settles `verification-failed` only
   * if closing fails.
   */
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

  /** No sign-in run admitted the attempt, so no login started; nothing to verify. */
  private async closeRefusedAttempt(
    session: CodexAuthenticationSession,
  ): Promise<void> {
    this.cancelled = true;
    await session.close().catch(() => undefined);
    if (this.session === session) this.session = null;
    // A cancel that raced this cleanup raised the usage fence and its
    // verification then found no session; no login ran, so release the fence
    // and read usage again (CAN-9909).
    if (this.endUsageTransition) {
      this.endUsageTransition();
      this.endUsageTransition = null;
      try {
        peekObservabilityService()?.noteCodexAccountTransition();
      } catch {
        // A failing observability listener must not skip session release.
      }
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
    // Abandonment closes the lease without a commit. Start a fresh read
    // here only if the shared app-server cutover actually succeeded.
    if (this.endUsageTransition) {
      this.endUsageTransition();
      this.endUsageTransition = null;
      try {
        peekObservabilityService()?.noteCodexAccountTransition({
          cutoverConfirmed,
          cutoverGeneration: nextCodexAccountCutoverGeneration(),
        });
      } catch {
        // A failing observability listener must not skip session release.
      }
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
      // A cancellation while start is awaiting its response retires that worker
      // first; late completion cannot overwrite the terminal attempt state.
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
      // Cancellation can abandon verification until the verified account is
      // sent to the owner. After dispatch, join the same result and keep the
      // recovery grant consistent with the account the owner can publish.
      this.committing = true;
      // Only after lease close, hand off synchronously to the commit's
      // post-cutover usage read. A failed verification keeps the fence.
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

  /**
   * The phase as it is now. A read through `this.state.phase` after an
   * early-return guard keeps the guard's narrowing across awaits, though
   * publishes and daemon requests change it meanwhile.
   */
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
    // The daemon owns the retry and asks for the check over `verify`.
    const settled = this.untilSettled();
    this.settling = settled;
    try {
      const route = await import('../sign-in-runs/daemon-sign-in-route');
      await route.retrySignInVerificationOnDaemon(signInRunId);
    } catch {
      // The daemon holds no attempt waiting to be checked: fail closed.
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
