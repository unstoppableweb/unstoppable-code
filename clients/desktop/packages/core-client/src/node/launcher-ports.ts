// Host-injected stand-ins for the C5 startup claim and C2c supervised launch;
// replace with their contracts once those land.
import type { CanopyDaemonProcessInspector } from './daemon-ports';
import type { CanopyClaimCause, CanopyGuardHolder } from './daemon-refusal';

/** Opaque, unique token per acquisition; never reused, retained on adoption. */
export type CanopyStartupClaimHandle = object;

export type CanopyStartupClaimAcquisition =
  | {
      readonly kind: 'acquired';
      readonly handle: CanopyStartupClaimHandle;
      /** Bind proof retained when this acquisition replaced a departed lineage. */
      readonly recovered?: { readonly endpointBound: boolean };
    }
  | { readonly kind: 'held' }
  | {
      readonly kind: 'ambiguous';
      /** Closed reason the claim state could not be proven; absent from older ports. */
      readonly cause?: CanopyClaimCause;
      /** Raw errno name; the launcher allowlists it before it crosses. */
      readonly errno?: string;
      /** With `stale_guard`: what held the guard; absent from older ports. */
      readonly guardHolder?: CanopyGuardHolder;
    };

export interface CanopyStartupClaimPort {
  tryAcquire(signal: AbortSignal): Promise<CanopyStartupClaimAcquisition>;
  /** Called only after confirmed child cleanup; signal fences late release completion. Never unlinks an endpoint. */
  release(
    handle: CanopyStartupClaimHandle,
    signal?: AbortSignal,
  ): Promise<'released' | 'not_owner' | 'ambiguous'>;
}

export interface CanopyDaemonSpawnCommand {
  readonly executable: string;
  readonly args: readonly string[];
  readonly signal: AbortSignal;
  /** Handed to the child for adoption; never encoded into `args`. */
  readonly claimHandle?: CanopyStartupClaimHandle;
}

export interface CanopySpawnedDaemon {
  readonly pid: number;
  /**
   * Set only when the child actually received the migration channel; a host
   * that dropped a requested channel (CAN-5865) leaves it unset.
   */
  readonly migrationChannel?: true;
  readonly exited: Promise<{
    readonly code: number | null;
    readonly signal: string | null;
  }>;
}

export interface CanopyDaemonSupervisor extends CanopyDaemonProcessInspector {
  /**
   * Resolves once a child exists. If native handle construction fails and
   * cleanup is unconfirmed, rejects with a CanopyClientError carrying
   * cleanupUnconfirmed=true; the launcher must retain its startup claim.
   */
  spawnDaemon(command: CanopyDaemonSpawnCommand): Promise<CanopySpawnedDaemon>;
  /** Atomically disowns an authenticated serving child; retained adapters need no commit hook. */
  commitDaemon?(daemon: CanopySpawnedDaemon, signal: AbortSignal): void;
  /**
   * CAN-9855: keeps a spawned, uncommitted child that is still running when
   * its launch ran out of time, instead of stopping it, so a later launch can
   * adopt it. `releaseClaim` frees the startup claim it was spawned with: the
   * host runs it once the child's exit is confirmed, and never after a
   * commit. Throws when another child is already kept; the launcher then
   * stops this one. Hosts without this stop such a child, as before.
   */
  retainDaemon?(
    daemon: CanopySpawnedDaemon,
    releaseClaim?: () => Promise<void>,
  ): void;
  /**
   * The kept child while it runs uncommitted. A launch adopts it instead of
   * spawning another and commits it once attached; an `expired` one, kept
   * past the host's bound, is stopped and replaced by a fresh spawn.
   */
  retainedDaemon?():
    | { readonly daemon: CanopySpawnedDaemon; readonly expired: boolean }
    | undefined;
  /** Stops the entire owned group, including descendants after root exit. */
  terminateDaemon(
    daemon: CanopySpawnedDaemon,
    signal: AbortSignal,
  ): Promise<void>;
}
