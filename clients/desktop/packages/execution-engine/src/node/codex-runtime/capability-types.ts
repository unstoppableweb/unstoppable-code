export interface CodexCapabilityLeaseFile {
  version: 1;
  threadId: string;
  snapshotId: string;
  fingerprint?: 2;
  rootContentIds: string[];
  kind: 'persisted-chat' | 'persisted-helper' | 'ephemeral';
  reasoningRouteFamily?: string;
  createdAt: string;
  updatedAt: string;
  expiresAt?: string;
}
