import type { WorkerAgentSignInProvider } from '@canopy/protocol/canopy-core';
import type { SignInLaunch } from './sign-in-worker-host';

/*
 * CAN-9909 codex-login flip: what Electron main keeps for each sign-in
 * attempt it hands core-daemon. The daemon owns the attempt (its phase, time
 * limits, cancellation and retries) and asks main, over the sign-in host
 * channel, to launch the staged sign-in, check its account or stop it. These
 * entries answer those requests; every credential, URL and device code stays
 * behind them in main. The registry has no daemon or Electron imports, so a
 * caller can attach its hooks without loading the daemon route.
 */

/** What the owner does for a daemon request about one attempt. */
export interface DaemonSignInAttemptHooks {
  /** Check the account the attempt produced and commit it; true if verified. */
  verify(): Promise<boolean>;
  /**
   * Stop the attempt: the owner's own cancel, the daemon's window closing,
   * or the run aborted (`runAborted`). Resolves once the stop has begun.
   */
  stop(reason: { readonly runAborted: boolean }): Promise<void>;
}

export interface DaemonSignInEntry {
  hooks?: DaemonSignInAttemptHooks;
  /** The staged launch, until the daemon's `launch` redeems it. */
  staged?: { readonly launch: SignInLaunch; readonly redeemed: () => void };
  /** The provider the run was staged for; a launch for another is refused. */
  provider?: WorkerAgentSignInProvider;
  /** The run's own signal, so a stop can tell an abort from a window. */
  runSignal?: AbortSignal;
  /** Stops a launch with no hooks (a launch that only honours its signal). */
  launching?: AbortController;
  launched: boolean;
}

const entries = new Map<string, DaemonSignInEntry>();

export function daemonSignInEntry(signInRunId: string): DaemonSignInEntry {
  let entry = entries.get(signInRunId);
  if (!entry) {
    entry = { launched: false };
    entries.set(signInRunId, entry);
  }
  return entry;
}

export function peekDaemonSignInEntry(
  signInRunId: string,
): DaemonSignInEntry | undefined {
  return entries.get(signInRunId);
}

/** Drops an entry nothing holds any more. */
export function releaseDaemonSignInEntry(signInRunId: string): void {
  const entry = entries.get(signInRunId);
  if (entry && !entry.hooks && !entry.staged) entries.delete(signInRunId);
}

/**
 * Attaches the owner's hooks for one attempt; the returned function detaches
 * them (once the attempt is complete).
 */
export function attachDaemonSignInHooks(
  signInRunId: string,
  hooks: DaemonSignInAttemptHooks,
): () => void {
  daemonSignInEntry(signInRunId).hooks = hooks;
  return (): void => {
    const entry = entries.get(signInRunId);
    if (entry?.hooks !== hooks) return;
    delete entry.hooks;
    releaseDaemonSignInEntry(signInRunId);
  };
}

/*
 * CAN-10731: why a run's sign-in did not start, kept until its run settles so
 * `beginSignInRun` logs it once. Only fixed step names and an error's name,
 * kind and code are kept: never a message, token, URL or anything typed.
 */
export interface SignInStartRefusal {
  readonly step: string;
  readonly cause?: unknown;
}
const MAX_REFUSALS = 64;
const refusals = new Map<string, SignInStartRefusal>();

/** An error's name and its payload's kind and code: never its message. */
export function describeSignInFailure(error: unknown): {
  name: string;
  kind?: string;
  code?: string;
} {
  const name = error instanceof Error ? error.name.slice(0, 64) : typeof error;
  const payload =
    typeof error === 'object' && error !== null && 'payload' in error
      ? error.payload
      : undefined;
  if (typeof payload !== 'object' || payload === null) return { name };
  const kind =
    'kind' in payload && typeof payload.kind === 'string'
      ? payload.kind.slice(0, 64)
      : undefined;
  const code =
    'code' in payload && typeof payload.code === 'string'
      ? payload.code.slice(0, 128)
      : undefined;
  return {
    name,
    ...(kind === undefined ? {} : { kind }),
    ...(code === undefined ? {} : { code }),
  };
}

/** The first refusal for a run wins: it is the step that failed. */
export function recordSignInStartRefusal(
  signInRunId: string,
  refusal: SignInStartRefusal,
): void {
  if (refusals.has(signInRunId)) return;
  if (refusals.size >= MAX_REFUSALS) {
    const oldest = refusals.keys().next();
    if (!oldest.done) refusals.delete(oldest.value);
  }
  refusals.set(signInRunId, refusal);
}

export function takeSignInStartRefusal(
  signInRunId: string,
): SignInStartRefusal | undefined {
  const refusal = refusals.get(signInRunId);
  refusals.delete(signInRunId);
  return refusal;
}

/** Test seam: forget every attempt. */
export function resetDaemonSignInEntriesForTests(): void {
  entries.clear();
  refusals.clear();
}
