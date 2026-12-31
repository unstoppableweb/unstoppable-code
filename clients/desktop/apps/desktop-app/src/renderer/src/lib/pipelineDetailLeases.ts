export interface PipelineDetailOwner {
  projectId: string | null;
  worktreeId: string | null;
}

export interface PipelineDetailLease {
  readonly executionId: string;
  readonly ownerKey: string;
}

interface LeaseRecord extends PipelineDetailLease {
  released: boolean;
}

const OWNERLESS_KEY = 'ownerless';

const leasesByExecution = new Map<string, Set<LeaseRecord>>();
const leasesByOwner = new Map<string, Set<LeaseRecord>>();
const summaryInterestCounts = new Map<string, number>();
type PipelineInterestChangeListener = (executionId: string) => void;
const pipelineInterestChangeListeners =
  new Set<PipelineInterestChangeListener>();

function notifyPipelineInterestChanged(executionId: string): void {
  pipelineInterestChangeListeners.forEach(
    (listener: PipelineInterestChangeListener): void => {
      listener(executionId);
    },
  );
}

export function subscribePipelineInterestChanges(
  listener: (executionId: string) => void,
): () => void {
  pipelineInterestChangeListeners.add(listener);
  return (): void => {
    pipelineInterestChangeListeners.delete(listener);
  };
}

export function pipelineDetailOwnerKey(
  owner: PipelineDetailOwner | null | undefined,
): string {
  if (!owner?.projectId || !owner.worktreeId) {
    return OWNERLESS_KEY;
  }
  return `${owner.projectId}/${owner.worktreeId}`;
}

function addToIndex(
  index: Map<string, Set<LeaseRecord>>,
  key: string,
  record: LeaseRecord,
): void {
  let records = index.get(key);
  if (!records) {
    records = new Set<LeaseRecord>();
    index.set(key, records);
  }
  records.add(record);
}

function removeFromIndex(
  index: Map<string, Set<LeaseRecord>>,
  key: string,
  record: LeaseRecord,
): void {
  const records = index.get(key);
  if (!records) return;
  records.delete(record);
  if (records.size === 0) {
    index.delete(key);
  }
}

function isLeaseRecord(lease: PipelineDetailLease): lease is LeaseRecord {
  return typeof Reflect.get(lease, 'released') === 'boolean';
}

export function acquirePipelineDetailLease(
  owner: PipelineDetailOwner | null | undefined,
  executionId: string,
): PipelineDetailLease {
  const record: LeaseRecord = {
    executionId,
    ownerKey: pipelineDetailOwnerKey(owner),
    released: false,
  };
  addToIndex(leasesByExecution, executionId, record);
  addToIndex(leasesByOwner, record.ownerKey, record);
  return record;
}

export function releasePipelineDetailLease(
  lease: PipelineDetailLease,
): boolean {
  if (!isLeaseRecord(lease) || lease.released) {
    return false;
  }
  lease.released = true;
  removeFromIndex(leasesByExecution, lease.executionId, lease);
  removeFromIndex(leasesByOwner, lease.ownerKey, lease);
  const releasedLastLease = !leasesByExecution.has(lease.executionId);
  if (releasedLastLease) {
    notifyPipelineInterestChanged(lease.executionId);
  }
  return releasedLastLease;
}

export function releasePipelineDetailLeasesForOwner(
  ownerKey: string,
): string[] {
  const records = leasesByOwner.get(ownerKey);
  if (!records) return [];
  const unleased = new Set<string>();
  for (const record of Array.from(records)) {
    if (releasePipelineDetailLease(record)) {
      unleased.add(record.executionId);
    }
  }
  return Array.from(unleased);
}

export function isPipelineExecutionLeased(executionId: string): boolean {
  return leasesByExecution.has(executionId);
}

export function acquirePipelineSummaryInterest(
  executionId: string,
): () => void {
  summaryInterestCounts.set(
    executionId,
    (summaryInterestCounts.get(executionId) ?? 0) + 1,
  );
  let released = false;
  return (): void => {
    if (released) return;
    released = true;
    const count = (summaryInterestCounts.get(executionId) ?? 1) - 1;
    if (count > 0) {
      summaryInterestCounts.set(executionId, count);
    } else {
      summaryInterestCounts.delete(executionId);
      notifyPipelineInterestChanged(executionId);
    }
  };
}

export function isPipelineExecutionRetainedByInterest(
  executionId: string,
): boolean {
  return (
    leasesByExecution.has(executionId) || summaryInterestCounts.has(executionId)
  );
}
