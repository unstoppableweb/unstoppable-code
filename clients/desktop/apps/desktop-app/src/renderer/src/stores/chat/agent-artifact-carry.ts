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

export interface AgentArtifactCarryRecord {
  readonly userMessageId: string;
  readonly receipts: readonly AgentArtifactCarryReceiptV1[];
}

const settledCarryRecords = new WeakMap<AgentArtifactCarryByTurn, string[]>();
const MAX_SETTLED_CARRY_RECORDS = 8;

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
