import { createHash } from 'node:crypto';
import type { ProviderAuthStateMachine } from '@canopy/core-runtime/node/agent/provider-auth';
import type { DelegationActorHost } from '@canopy/core-runtime/node/agent/delegation-actor/actor-host';
import type { DaemonChildHarness } from './delegated-child-policy';
import {
  daemonDelegationPolicyStamp,
  daemonProviderAuthGeneration,
  readDaemonDelegationPolicy,
} from './delegation-child-runs';

export const DAEMON_DELEGATION_REVOCATION_INTERVAL_MS = 1_000;

const DAEMON_CHILD_HARNESSES: readonly DaemonChildHarness[] = ['codex'];

interface PolicyFacts {
  readonly off: boolean;
  readonly models: string;
}

interface Facts extends PolicyFacts {
  readonly auth: string | undefined;
  readonly revision: number;
}

const firstSignIn = (before: Facts, now: Facts): boolean =>
  before.auth === undefined &&
  now.auth !== undefined &&
  now.revision === before.revision + 1;

export interface DaemonDelegationRevocation {
  check(): Promise<boolean>;
  start(): void;
  stop(): void;
}

export function createDaemonDelegationRevocation(options: {
  readonly brokers: Pick<
    DelegationActorHost,
    'revokeHarness' | 'gateActors' | 'hasActors'
  >;
  readonly dataRoot: string;
  readonly providerAuth: Pick<
    ProviderAuthStateMachine,
    'snapshot' | 'signInSequence'
  >;
  readonly intervalMs?: number;
  readonly harnesses?: readonly DaemonChildHarness[];
  readonly onError?: (error: unknown) => void;
}): DaemonDelegationRevocation {
  const harnesses = options.harnesses ?? DAEMON_CHILD_HARNESSES;
  const seen = new Map<DaemonChildHarness, Facts>();
  let tail: Promise<boolean> = Promise.resolve(false);
  let timer: ReturnType<typeof setInterval> | undefined;
  let baseline: Promise<unknown> = Promise.resolve();
  let releaseGate: (() => void) | undefined;
  let known:
    | { readonly stamp: string; readonly facts: PolicyFacts }
    | undefined;
  let ticking = false;
  let stopped = false;

  const readPolicyFacts = async (): Promise<PolicyFacts> => {
    const stamp = await daemonDelegationPolicyStamp(options.dataRoot);
    if (stamp !== undefined && known?.stamp === stamp) return known.facts;
    const policy = await readDaemonDelegationPolicy(options.dataRoot).catch(
      () => undefined,
    );
    const facts = {
      off: !policy || policy.mode === 'off',
      models: createHash('sha256')
        .update(JSON.stringify(policy?.modelPolicy ?? null))
        .digest('hex'),
    };
    known = stamp !== undefined && policy ? { stamp, facts } : undefined;
    return facts;
  };

  const read = async (harness: DaemonChildHarness): Promise<Facts> => {
    const policyFacts = await readPolicyFacts();
    const snapshot = options.providerAuth.snapshot();
    return {
      auth: daemonProviderAuthGeneration(
        {
          snapshot: () => snapshot,
          signInSequence: (provider) =>
            options.providerAuth.signInSequence(provider),
        },
        harness,
      ),
      revision: snapshot.revision,
      ...policyFacts,
    };
  };

  const compareOne = async (harness: DaemonChildHarness): Promise<boolean> => {
    const now = await read(harness);
    const before = seen.get(harness);
    if (!before) {
      seen.set(harness, now);
      return false;
    }
    const revoke =
      (now.auth !== before.auth && !firstSignIn(before, now)) ||
      (now.off && !before.off) ||
      now.models !== before.models;
    if (!revoke) {
      const signedOut = before.auth === undefined && now.auth === undefined;
      seen.set(
        harness,
        signedOut ? { ...now, revision: before.revision } : now,
      );
      return false;
    }
    if (stopped) return false;
    try {
      await options.brokers.revokeHarness(harness);
      seen.set(harness, now);
      return true;
    } catch (error) {
      options.onError?.(error);
      return false;
    }
  };

  const compare = async (): Promise<boolean> => {
    let revoked = false;
    for (const harness of harnesses)
      revoked = (await compareOne(harness)) || revoked;
    return revoked;
  };

  const check = (): Promise<boolean> => {
    const next = tail.then(compare, compare);
    tail = next.catch(() => false);
    return next;
  };

  const rebase = (): Promise<unknown> => {
    const adopt = async (): Promise<boolean> => {
      seen.clear();
      for (const harness of harnesses) seen.set(harness, await read(harness));
      return false;
    };
    tail = tail.then(adopt, adopt).catch(() => false);
    return tail;
  };

  const tick = (): void => {
    if (ticking) return;
    if (!options.brokers.hasActors()) {
      clearInterval(timer);
      timer = undefined;
      return;
    }
    ticking = true;
    void check()
      .catch(() => undefined)
      .finally(() => {
        ticking = false;
      });
  };

  const watchActors = (): Promise<unknown> => {
    if (stopped) return Promise.resolve();
    if (!timer) {
      timer = setInterval(
        tick,
        options.intervalMs ?? DAEMON_DELEGATION_REVOCATION_INTERVAL_MS,
      );
      timer.unref?.();
      baseline = rebase();
    }
    return baseline;
  };

  return {
    check,
    start() {
      if (releaseGate || stopped) return;
      releaseGate = options.brokers.gateActors(watchActors);
      if (options.brokers.hasActors()) void watchActors();
    },
    stop() {
      stopped = true;
      releaseGate?.();
      releaseGate = undefined;
      if (timer) clearInterval(timer);
      timer = undefined;
    },
  };
}
