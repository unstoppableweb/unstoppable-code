export type ArchiveSafetyResult =
  | {
      readonly kind: 'held';
      readonly sandboxId: string;
      readonly providerSessionId: string;
      readonly fenceId: string;
      readonly lfs: 'absent' | 'objects-durable';
    }
  | {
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
