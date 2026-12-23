/**
 * CAN-9909 B5a (#15223 I2): the daemon stops its live delegated children
 * when the authority they were admitted under goes away, as Electron main's
 * `revokeManagedDelegations` does. A child admitted under one Codex sign-in
 * must not outlive a sign-out or an account change, and none may outlive
 * Subagents turned off (or an unreadable preferences file) or a change to
 * the delegation model policy.
 *
 * The daemon's provider auth state has no change subscription and the
 * preferences can change under it, so the watcher compares the same facts
 * the child admission checks (`daemonCodexAuthGeneration`,
 * `readDaemonDelegationPolicy`) on a short timer. On a change it revokes the
 * Codex harness on every live broker actor (the daemon runs Codex children
 * only), which fences new launches on the old generation and stops the
 * running ones through the child's own stop. A failed revocation leaves the
 * old facts in place, so the next tick tries again.
 */
import { createHash } from 'node:crypto';
import type { ProviderAuthStateMachine } from '@canopy/core-runtime/node/agent/provider-auth';
import type { DelegationActorHost } from '@canopy/core-runtime/node/agent/delegation-actor/actor-host';
import {
  daemonCodexAuthGeneration,
  readDaemonDelegationPolicy,
} from './delegation-child-runs';

/** How often the watcher compares the facts, unless a caller checks sooner. */
export const DAEMON_DELEGATION_REVOCATION_INTERVAL_MS = 1_000;

/** The harness every daemon-run child is on. */
const DAEMON_CHILD_HARNESS = 'codex';

interface Facts {
  /** The confirmed Codex sign-in generation; undefined when signed out. */
  readonly auth: string | undefined;
  /** Subagents are off, or the preferences cannot be read. */
  readonly off: boolean;
  /** The delegation model policy, as a digest. */
  readonly models: string;
}

export interface DaemonDelegationRevocation {
  /** Compares the facts now; true when it revoked. */
  check(): Promise<boolean>;
  start(): void;
  stop(): void;
}

export function createDaemonDelegationRevocation(options: {
  readonly brokers: Pick<DelegationActorHost, 'revokeHarness'>;
  readonly dataRoot: string;
  readonly providerAuth: Pick<
    ProviderAuthStateMachine,
    'snapshot' | 'signInSequence'
  >;
  readonly intervalMs?: number;
  readonly onError?: (error: unknown) => void;
}): DaemonDelegationRevocation {
  let seen: Facts | undefined;
  let tail: Promise<boolean> = Promise.resolve(false);
  let timer: ReturnType<typeof setInterval> | undefined;
  /** A timer tick's check still runs; the next tick skips. */
  let ticking = false;
  let stopped = false;

  const read = async (): Promise<Facts> => {
    const policy = await readDaemonDelegationPolicy(options.dataRoot).catch(
      () => undefined,
    );
    return {
      auth: daemonCodexAuthGeneration(options.providerAuth),
      off: !policy || policy.mode === 'off',
      models: createHash('sha256')
        .update(JSON.stringify(policy?.modelPolicy ?? null))
        .digest('hex'),
    };
  };

  const compare = async (): Promise<boolean> => {
    const now = await read();
    const before = seen;
    if (!before) {
      seen = now;
      return false;
    }
    const revoke =
      now.auth !== before.auth ||
      (now.off && !before.off) ||
      now.models !== before.models;
    if (!revoke) {
      seen = now;
      return false;
    }
    // A stopped watcher revokes nothing: its brokers may be closed.
    if (stopped) return false;
    try {
      await options.brokers.revokeHarness(DAEMON_CHILD_HARNESS);
      seen = now;
      return true;
    } catch (error) {
      options.onError?.(error);
      return false;
    }
  };

  const check = (): Promise<boolean> => {
    const next = tail.then(compare, compare);
    tail = next.catch(() => false);
    return next;
  };

  return {
    check,
    start() {
      if (timer || stopped) return;
      const tick = (): void => {
        // A hung revocation never piles up one check per interval.
        if (ticking) return;
        ticking = true;
        void check()
          .catch(() => undefined)
          .finally(() => {
            ticking = false;
          });
      };
      tick();
      timer = setInterval(
        tick,
        options.intervalMs ?? DAEMON_DELEGATION_REVOCATION_INTERVAL_MS,
      );
      timer.unref?.();
    },
    /** Final: ends the timer, and a check in flight revokes nothing. */
    stop() {
      stopped = true;
      if (timer) clearInterval(timer);
      timer = undefined;
    },
  };
}
