import type { CanopyDaemonProcessInspector } from './daemon-ports';
import type { CanopyClaimCause, CanopyGuardHolder } from './daemon-refusal';

export type CanopyStartupClaimHandle = object;

export type CanopyStartupClaimAcquisition =
  | {
      readonly kind: 'acquired';
      readonly handle: CanopyStartupClaimHandle;
      readonly recovered?: { readonly endpointBound: boolean };
    }
  | { readonly kind: 'held' }
  | {
      readonly kind: 'ambiguous';
      readonly cause?: CanopyClaimCause;
      readonly errno?: string;
      readonly guardHolder?: CanopyGuardHolder;
    };

export interface CanopyStartupClaimPort {
  tryAcquire(signal: AbortSignal): Promise<CanopyStartupClaimAcquisition>;
  release(
    handle: CanopyStartupClaimHandle,
    signal?: AbortSignal,
  ): Promise<'released' | 'not_owner' | 'ambiguous'>;
}

export interface CanopyDaemonSpawnCommand {
  readonly executable: string;
  readonly args: readonly string[];
  readonly signal: AbortSignal;
  readonly claimHandle?: CanopyStartupClaimHandle;
}

export interface CanopySpawnedDaemon {
  readonly pid: number;
  readonly migrationChannel?: true;
  readonly exited: Promise<{
    readonly code: number | null;
    readonly signal: string | null;
  }>;
}

export interface CanopyDaemonSupervisor extends CanopyDaemonProcessInspector {
  spawnDaemon(command: CanopyDaemonSpawnCommand): Promise<CanopySpawnedDaemon>;
  commitDaemon?(daemon: CanopySpawnedDaemon, signal: AbortSignal): void;
  retainDaemon?(
    daemon: CanopySpawnedDaemon,
    releaseClaim?: () => Promise<void>,
  ): void;
  retainedDaemon?():
    | { readonly daemon: CanopySpawnedDaemon; readonly expired: boolean }
    | undefined;
  terminateDaemon(
    daemon: CanopySpawnedDaemon,
    signal: AbortSignal,
  ): Promise<void>;
}
