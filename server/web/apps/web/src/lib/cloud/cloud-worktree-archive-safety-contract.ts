// ---------------------------------------------------------------------------
// Cloud worktree archive safety port (REG-3022). Types only.
//
// Archiving checkpoints, tears down and stops a worktree's sandbox, and Core
// requires that order. Refusing new web requests does not drain existing
// terminals, detached writers or generic commands, so the archive job may
// checkpoint only while a provider- and Core-backed fence proves nothing else
// can write to the sandbox generation. This contract is that proof's shape.
// Production takes Core's archive fence (`createCoreArchiveSafety`); an
// absent port is the refusing adapter, which answers `blocked`, and then
// only an explicit discard may proceed to teardown.
// ---------------------------------------------------------------------------

export type ArchiveSafetyResult =
  | {
      readonly kind: 'held';
      readonly sandboxId: string;
      readonly providerSessionId: string;
      readonly fenceId: string;
      readonly lfs: 'absent' | 'objects-durable';
    }
  | {
      /** The fence is still draining writers: ask again after `retryAfterMs`. */
      readonly kind: 'pending';
      readonly sandboxId: string;
      readonly fenceId: string;
      readonly retryAfterMs: number;
    }
  | {
      readonly kind: 'blocked';
      readonly code:
        | 'cloud-worktree-archive-isolation-unavailable'
        | 'cloud-worktree-checkpoint-lfs-unsupported';
      readonly message: string;
    };

export interface CloudWorktreeArchiveSafetyPort {
  /**
   * The fence stopped the sandbox to drain it, and Core admits only calls
   * carrying its id (`archiveFenceId`) as the owner's. The job then
   * re-samples under the fence, waking it, and passes the id to its git and
   * teardown calls. Absent for a fence that drains nothing.
   */
  readonly drainsSandbox?: boolean;
  acquire(input: {
    readonly sandboxId: string;
    readonly archiveAttempt: number;
    readonly lifecycleRevision: number;
  }): Promise<ArchiveSafetyResult>;
  verifyHeld(input: {
    readonly sandboxId: string;
    readonly providerSessionId: string;
    readonly fenceId: string;
  }): Promise<boolean>;
  release(input: {
    readonly sandboxId: string;
    readonly fenceId: string;
  }): Promise<void>;
}
