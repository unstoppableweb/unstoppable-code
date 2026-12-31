export type ReplicaObservation<T> =
  | { state: 'unknown' }
  | { state: 'known'; value: T };

export type ReplicaRemoteIdentity =
  | { state: 'local-only' }
  | ReplicaObservation<string>;

export interface WorktreeRepositoryReplica {
  authorityId: string;
  workspaceId: string;
  worktreeId: string;
  repoId: string;
  targetId: { primaryAuthorityId: string; targetId: string };
  replicaId: string;
  remoteIdentity: ReplicaRemoteIdentity;
  branchName: ReplicaObservation<string>;
  baseOid: ReplicaObservation<string>;
  localHeadOid: ReplicaObservation<string>;
  observedRemoteHeadOid: ReplicaObservation<string>;
  expectedRemoteHeadOid: ReplicaObservation<string>;
  syncMode:
    | { state: 'unconfigured' }
    | {
        state: 'configured';
        mode: 'handoff' | 'shared-branch' | 'isolated-branch';
      };
  syncState:
    | 'not-yet-observed'
    | 'provisioning'
    | 'in_sync'
    | 'ahead'
    | 'behind'
    | 'diverged'
    | 'conflicted'
    | 'reconciling'
    | 'unavailable';
}

export type WorktreeReplicaState =
  | { state: 'never-recorded' }
  | { state: 'unreadable' }
  | {
      state: 'recorded';
      primarySnapshotRevision: ReplicaObservation<number>;
      repositories: WorktreeRepositoryReplica[];
    };
