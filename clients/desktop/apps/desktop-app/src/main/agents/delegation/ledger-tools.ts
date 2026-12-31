import type { AgentRunRequest } from '@canopy/desktop-shared/node/delegation';
import { AGENT_DELEGATION_TASK_IDS_MAX } from '@canopy/protocol/delegation';
import type {
  DelegationContinuationCandidate,
  DelegationLineage,
} from '@canopy/desktop-shared/node/delegation/broker';
import type { LocalDelegationContext } from '@canopy/desktop-shared/node/delegation/local-runner';
import type { DelegationParent } from '@canopy/desktop-shared/node/delegation/parent';
import type {
  LedgerHarness,
  LedgerToolsHost,
  LedgerToolsRuntime,
} from '../../canopy-tools/ledger-tools-runtime';
import {
  buildAssignedLedgerEntriesPrompt,
  type AssignedLedgerEntry,
} from '../../canopy-tools/prompting';
import { logMainProcessWarn } from '../../lib/main-process-logging';
import type { LedgerLiveDelegate } from '../../ledger/delegate-owners';

export interface ChildLedgerTools extends LedgerToolsRuntime {
  systemPrompt(): string;
  dispose(): void;
}

export interface ChildLedgerRunContext {
  readonly isLive: () => boolean;
  readonly lineage: DelegationLineage | undefined;
  readonly selectedRepoId?: string;
  readonly host?: LedgerToolsHost;
}

function ledgerHarnessOf(harnessId: string): LedgerHarness | null {
  return harnessId === 'claude' ||
    harnessId === 'codex' ||
    harnessId === 'opencode'
    ? harnessId
    : null;
}

export async function openChildLedgerTools(
  request: AgentRunRequest,
  context: ChildLedgerRunContext,
): Promise<ChildLedgerTools | null> {
  const harness = ledgerHarnessOf(request.route.harnessId);
  if (harness === null) return null;
  const parent = request.parent;
  const lineage = context.lineage ?? parent;
  const { openLedgerDelegateTools } =
    await import('../../canopy-tools/ledger-tools-runtime');
  const ledger = await openLedgerDelegateTools({
    target: {
      projectId: parent.projectId,
      worktreeId: parent.worktreeId,
      chatId: parent.chatId,
    },
    harness,
    readSettings: () => ({
      model: request.route.runtimeModelId,
      thinkingEffort: request.route.effectiveThinkingLevel ?? null,
      planMode: false,
    }),
    ...(context.selectedRepoId === undefined
      ? {}
      : { selectedRepoId: context.selectedRepoId }),
    delegate: {
      delegationId: request.delegationId,
      description: request.task.description,
      runGeneration: request.runGeneration,
      parent:
        lineage.parentDelegationId === undefined
          ? { kind: 'chat' }
          : {
              kind: 'managed_delegation',
              delegationId: lineage.parentDelegationId,
              description: lineage.parentDescription ?? null,
            },
      isLive: context.isLive,
    },
    ...(context.host === undefined ? {} : { host: context.host }),
  });
  if (ledger === null) return null;

  const taskIds = (request.task.taskIds ?? []).slice(
    0,
    AGENT_DELEGATION_TASK_IDS_MAX,
  );
  const feedRuntime = ledger.delegationFeed;
  if (taskIds.length === 0 || feedRuntime === undefined) return ledger;

  const requestedIds = new Set(taskIds);
  const titlesById = new Map<string, string>();
  try {
    for (const entry of await feedRuntime.readAssignedEntries(taskIds)) {
      if (requestedIds.has(entry.entryId) && !titlesById.has(entry.entryId))
        titlesById.set(entry.entryId, entry.title);
    }
  } catch {
    logMainProcessWarn(
      '[delegation] Unable to read assigned Feed entries for delegate prompt',
    );
    return ledger;
  }
  const assignedEntries: AssignedLedgerEntry[] = taskIds.flatMap((entryId) => {
    const title = titlesById.get(entryId);
    return title === undefined ? [] : [{ entryId, title }];
  });
  const assignmentPrompt = buildAssignedLedgerEntriesPrompt(
    harness,
    assignedEntries,
  );
  if (assignmentPrompt.length === 0) return ledger;

  return {
    execute: (key, rawArgs, invocation) =>
      ledger.execute(key, rawArgs, invocation),
    systemPrompt: () => `${ledger.systemPrompt()}\n${assignmentPrompt}`,
    dispose: () => ledger.dispose(),
    ...(ledger.delegationFeed === undefined
      ? {}
      : { delegationFeed: ledger.delegationFeed }),
  };
}

export async function retainChildLedgerTools(
  context: LocalDelegationContext,
  delegation: DelegationParent | undefined,
  open:
    | ((
        context: LocalDelegationContext,
      ) => Promise<ChildLedgerTools | undefined>)
    | undefined,
): Promise<ChildLedgerTools | undefined> {
  if (delegation === undefined || open === undefined) return undefined;
  const ledger = await open(context);
  if (ledger !== undefined) {
    const { configureDelegationFeed } = await import('./service');
    context.retain(
      () => {
        configureDelegationFeed(delegation, undefined);
        ledger.dispose();
        return Promise.resolve();
      },
      { label: 'ledger-tools', phase: 'parent' },
    );
    configureDelegationFeed(delegation, ledger);
  }
  return ledger;
}

export function childLedgerGuidance(
  ledger: ChildLedgerTools | undefined,
): string {
  return ledger === undefined ? '' : `\n${ledger.systemPrompt()}`;
}

export function toLedgerLiveDelegates(
  candidates: readonly DelegationContinuationCandidate[],
): LedgerLiveDelegate[] {
  return candidates.map((candidate): LedgerLiveDelegate => ({
    delegationId: candidate.delegationId,
    description: candidate.description,
    runGeneration: candidate.runGeneration,
    rootChatId: candidate.chatId,
    createdAt: isoTime(candidate.createdAt),
  }));
}

function isoTime(epochMs: number): string | null {
  const time = new Date(epochMs);
  return Number.isNaN(time.getTime()) ? null : time.toISOString();
}
