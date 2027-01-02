import type { WorkerAgentSignInProvider } from '@canopy/protocol/canopy-core';
import type { SignInLaunch } from './sign-in-worker-host';

export interface DaemonSignInAttemptHooks {
  verify(): Promise<boolean>;
  stop(reason: { readonly runAborted: boolean }): Promise<void>;
}

export interface DaemonSignInEntry {
  hooks?: DaemonSignInAttemptHooks;
  staged?: { readonly launch: SignInLaunch; readonly redeemed: () => void };
  provider?: WorkerAgentSignInProvider;
  runSignal?: AbortSignal;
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

export function releaseDaemonSignInEntry(signInRunId: string): void {
  const entry = entries.get(signInRunId);
  if (entry && !entry.hooks && !entry.staged) entries.delete(signInRunId);
}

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

export interface SignInStartRefusal {
  readonly step: string;
  readonly cause?: unknown;
}
const MAX_REFUSALS = 64;
const refusals = new Map<string, SignInStartRefusal>();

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
