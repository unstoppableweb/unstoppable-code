// Merging watched-run snapshots into a chat tab's persisted turn carry.
import type {
  AgentArtifactCarryByTurn,
  AgentArtifactCarryReceiptV1,
} from '@canopy/desktop-shared/types';
import {
  agentArtifactCarryIdentity,
  isSameAgentArtifactCarryReceipt,
  normalizeAgentArtifactCarryByTurn,
} from '@canopy/desktop-shared/lib/agent-artifacts';
import { latestGitHubRunObservation } from '@canopy/protocol/agent-artifacts';
import { refreshCarriedGitHubWorkflowRun } from '@/components/chat/agent-artifact-projection';
import type { ChatMessage } from './types';

/** Receipts to record into one user turn's carry. */
export interface AgentArtifactCarryRecord {
  readonly userMessageId: string;
  readonly receipts: readonly AgentArtifactCarryReceiptV1[];
}

/**
 * Record batches that left a stored carry unchanged, keyed by that carry
 * object (CAN-9294). Over the size budget, normalize stores a GitHub run as a
 * summary without its jobs, while every watcher broadcast brings the full
 * snapshot again. Each repeat differs from the stored summary but normalizes
 * back to it, so without this a chat re-ran the whole budget pass on every
 * broadcast. Any write, reload or echo from main replaces the carry object,
 * which drops its entries. A batch is the turn owners plus the records,
 * kept as a fixed-size fingerprint of their JSON, so only an identical batch
 * is skipped and an entry never holds the snapshots themselves.
 */
const settledCarryRecords = new WeakMap<AgentArtifactCarryByTurn, string[]>();
const MAX_SETTLED_CARRY_RECORDS = 8;

/** The text's length and two independent 32-bit hashes (FNV-1a, djb2). */
function batchFingerprint(text: string): string {
  let fnv = 0x811c9dc5;
  let djb = 5381;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    fnv = Math.imul(fnv ^ code, 0x01000193);
    djb = Math.imul(djb, 33) ^ code;
  }
  return `${text.length}:${(fnv >>> 0).toString(36)}:${(djb >>> 0).toString(36)}`;
}

/**
 * The batch's fingerprint, with each distinct job list or definition graph
 * written once: the hook's per-turn records share their run's snapshot
 * objects, so a settled hit serializes each run once rather than per turn.
 */
function batchKey(
  owners: readonly string[],
  owned: readonly AgentArtifactCarryRecord[],
): string {
  const shared = new Map<unknown, number>();
  const records = JSON.stringify(
    [owners, owned.map((record) => [record.userMessageId, record.receipts])],
    (key, value: unknown) => {
      if (key !== 'jobs' && key !== 'definition') return value;
      if (typeof value !== 'object' || value === null) return value;
      if (!shared.has(value)) shared.set(value, shared.size);
      return shared.get(value);
    },
  );
  return batchFingerprint(records + JSON.stringify([...shared.keys()]));
}

/** An older run attempt, or an older observation of the same attempt. */
function isOlderGitHubObservation(
  current: AgentArtifactCarryReceiptV1,
  next: AgentArtifactCarryReceiptV1,
): boolean {
  if (
    current.kind !== 'github_workflow_run' ||
    next.kind !== 'github_workflow_run'
  ) {
    return false;
  }
  if (next.runAttempt !== current.runAttempt) {
    return next.runAttempt < current.runAttempt;
  }
  return (
    latestGitHubRunObservation(next).localeCompare(
      latestGitHubRunObservation(current),
    ) < 0
  );
}

/**
 * Merge `records` into the tab's carry: each record's receipts replace that
 * turn's receipts of the same identity unless they describe the same
 * observation, and every turn carrying the same GitHub run follows it to the
 * newest snapshot, so each turn's persisted card reaches the final state.
 * Records for a turn that is not one of the tab's user messages are ignored.
 *
 * Returns the normalized carry to store, or `undefined` when nothing would
 * change. Normalize runs at most once per call, and not at all when the
 * records repeat a batch that already left this carry unchanged. It still
 * runs when the records match the carry, since a carry written elsewhere,
 * such as by transcript sync, may not be normalized yet.
 */
export function mergeAgentArtifactCarryRecords(
  tab: {
    readonly messages: readonly ChatMessage[];
    readonly agentArtifactCarryByTurn?: AgentArtifactCarryByTurn;
  },
  records: readonly AgentArtifactCarryRecord[],
): AgentArtifactCarryByTurn | undefined {
  const owners = tab.messages
    .filter((message) => message.role === 'user')
    .map((message) => message.id);
  const ownerIds = new Set(owners);
  const owned = records.filter(
    (record) =>
      record.receipts.length > 0 && ownerIds.has(record.userMessageId),
  );
  if (owned.length === 0) return undefined;

  const stored = tab.agentArtifactCarryByTurn;
  const batch = stored ? batchKey(owners, owned) : undefined;
  const settled = stored ? settledCarryRecords.get(stored) : undefined;
  if (batch !== undefined && settled?.includes(batch)) return undefined;

  const merged: AgentArtifactCarryByTurn = { ...stored };
  for (const { userMessageId, receipts } of owned) {
    const byIdentity = new Map(
      (merged[userMessageId] ?? []).map((receipt) => [
        agentArtifactCarryIdentity(receipt),
        receipt,
      ]),
    );
    let turnChanged = false;
    for (const receipt of receipts) {
      const identity = agentArtifactCarryIdentity(receipt);
      const current = byIdentity.get(identity);
      if (
        current &&
        (isSameAgentArtifactCarryReceipt(current, receipt) ||
          isOlderGitHubObservation(current, receipt))
      ) {
        continue;
      }
      byIdentity.set(identity, receipt);
      turnChanged = true;
    }
    if (turnChanged) {
      merged[userMessageId] = Array.from(byIdentity.values());
    }
  }
  const observed = owned.flatMap((record) => record.receipts);
  for (const [turnId, receipts] of Object.entries(merged)) {
    const refreshed = receipts.map((carried) =>
      refreshCarriedGitHubWorkflowRun(carried, observed),
    );
    if (refreshed.some((receipt, index) => receipt !== receipts[index])) {
      merged[turnId] = refreshed;
    }
  }

  const normalized = normalizeAgentArtifactCarryByTurn(merged, ownerIds);
  if (normalized && JSON.stringify(normalized) !== JSON.stringify(stored)) {
    return normalized;
  }
  if (stored && batch !== undefined) {
    settledCarryRecords.set(
      stored,
      [...(settled ?? []), batch].slice(-MAX_SETTLED_CARRY_RECORDS),
    );
  }
  return undefined;
}
