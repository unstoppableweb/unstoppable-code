import type { WorkerAgentTurnScope } from '@canopy/protocol/canopy-core';

export interface AdmittedTurnApprovalKey {
  readonly turnRunId: string;
  readonly scope: WorkerAgentTurnScope;
}

interface Entry<Admitted> {
  readonly key: AdmittedTurnApprovalKey;
  readonly policyRevision: number;
  readonly admitted: Admitted;
}

const sameKey = (
  a: AdmittedTurnApprovalKey,
  b: AdmittedTurnApprovalKey,
): boolean =>
  a.turnRunId === b.turnRunId &&
  a.scope.workspaceId === b.scope.workspaceId &&
  a.scope.worktreeId === b.scope.worktreeId &&
  a.scope.chatId === b.scope.chatId;

export class AdmittedTurnApprovals<Admitted> {
  private readonly entries = new Map<string, Entry<Admitted>>();

  add(
    admissionId: string,
    key: AdmittedTurnApprovalKey,
    policyRevision: number,
    admitted: Admitted,
  ): boolean {
    if (this.entries.has(admissionId)) return false;
    this.entries.set(admissionId, { key, policyRevision, admitted });
    return true;
  }

  read(admissionId: string, key: AdmittedTurnApprovalKey): Admitted | null {
    const entry = this.entries.get(admissionId);
    return entry && sameKey(entry.key, key) ? entry.admitted : null;
  }

  release(admissionId: string): void {
    this.entries.delete(admissionId);
  }

  get size(): number {
    return this.entries.size;
  }
}
