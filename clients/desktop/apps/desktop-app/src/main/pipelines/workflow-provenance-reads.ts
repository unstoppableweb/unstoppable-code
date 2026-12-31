import { assembleWorkflowHistoryView } from '@canopy/core-runtime/node/pipeline';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import type { WorkflowHistoryView } from '@canopy/protocol/pipelines';
import type { CommittedScheduleProvenance } from '../automations/service';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';

import {
  workflowChangedByRow,
  workflowCreatedByRow,
  workflowProvenanceMatchesCreatedBy,
  type WorkflowCreatedByFilter,
  type WorkflowCreatedByRow,
  type WorkflowProvenanceChat,
  type PipelineInfo,
  type WorkflowProvenanceLog,
} from '@canopy/protocol/pipelines';
import {
  readUserPipelineMetadata,
  readUserPipelineMetadataEntries,
  userPipelineLocalMetadataSnapshot,
} from './pipeline-local-metadata-store';
import {
  workflowProvenanceLogReader,
  workflowProvenanceLogWithCurrentWorktreeIds,
} from '../lib/workflow-provenance-references';
import {
  decideSameOwnerAccess,
  resolveProjectSavedOwner,
  type ResolvedProjectOwner,
} from '../lib/project-owner';

export async function userWorkflowProvenanceLog(
  pipelineId: string,
): Promise<WorkflowProvenanceLog | undefined> {
  const log = (await readUserPipelineMetadata(pipelineId, 'provenance'))
    ?.workflowProvenance;
  return log && workflowProvenanceLogWithCurrentWorktreeIds(log);
}

export async function withWorkflowMakers<
  T extends { id: string; source: string },
>(
  rows: readonly T[],
  createdBy: WorkflowCreatedByFilter | undefined,
  caller: WorkflowProvenanceChat | undefined,
): Promise<Array<T & { createdBy?: WorkflowCreatedByRow }>> {
  const metadata = await readUserPipelineMetadataEntries(
    rows.flatMap((row) => (row.source === 'user' ? [row.id] : [])),
    'provenance',
  );
  const readLog = workflowProvenanceLogReader();
  return rows.flatMap((row) => {
    const stored =
      row.source === 'user'
        ? metadata?.get(row.id)?.workflowProvenance
        : undefined;
    const log = stored && readLog(stored);
    if (
      createdBy !== undefined &&
      !workflowProvenanceMatchesCreatedBy(log, createdBy, caller)
    )
      return [];
    const maker = workflowCreatedByRow(log);
    return [maker ? { ...row, createdBy: maker } : row];
  });
}

export function withPipelineListMakers(
  rows: readonly PipelineInfo[],
): PipelineInfo[] {
  const metadataOf = userPipelineLocalMetadataSnapshot();
  const readLog = workflowProvenanceLogReader();
  return rows.map((listed) => {
    const { madeBy: staleMaker, changedBy: staleChange, ...row } = listed;
    void staleMaker;
    void staleChange;
    if (row.source !== 'user') return row;
    const stored = metadataOf(row.id).workflowProvenance;
    const log = stored && readLog(stored);
    const maker = workflowCreatedByRow(log);
    const change = workflowChangedByRow(log);
    return {
      ...row,
      ...(maker ? { madeBy: maker } : {}),
      ...(change ? { changedBy: change } : {}),
    };
  });
}

export type ProvenanceChatReadDecider = (
  chat: WorkflowProvenanceChat,
) => Promise<boolean>;

export function provenanceChatReadDecider(
  callerOwner: ResolvedProjectOwner,
): ProvenanceChatReadDecider {
  const decisions = new Map<string, Promise<boolean>>();
  return (chat) => {
    const key = JSON.stringify([chat.projectId, chat.worktreeId]);
    let decision = decisions.get(key);
    if (!decision) {
      decision = decideSameOwnerAccess(callerOwner, {
        projectId: chat.projectId,
        worktreeId: chat.worktreeId,
      }).then(
        (result) => result.kind === 'allowed',
        () => false,
      );
      decisions.set(key, decision);
    }
    return decision;
  };
}

export function callerProvenanceChatReadDecider(caller: {
  projectId: string;
  worktreeId: string;
}): ProvenanceChatReadDecider {
  let decider: Promise<ProvenanceChatReadDecider> | undefined;
  return async (chat) => {
    decider ??= resolveProjectSavedOwner({
      projectId: caller.projectId,
      worktreeId: caller.worktreeId,
    }).then(provenanceChatReadDecider);
    return (await decider)(chat);
  };
}

export async function withReadableMakerChats<
  T extends { createdBy?: WorkflowCreatedByRow },
>(rows: readonly T[], canReadChat: ProvenanceChatReadDecider): Promise<T[]> {
  return Promise.all(
    rows.map(async (row): Promise<T> => {
      const maker = row.createdBy;
      if (
        (maker?.kind !== 'agent' && maker?.kind !== 'workflow_assistant') ||
        !maker.chat ||
        (await canReadChat(maker.chat))
      )
        return row;
      return { ...row, createdBy: { kind: maker.kind } };
    }),
  );
}

interface WindowHistoryBot {
  readonly name: string;
  readonly deleted: boolean;
}

interface WindowWorkflowHistoryDeps {
  readonly workflowLog: (
    pipelineId: string,
  ) => Promise<WorkflowProvenanceLog | undefined>;
  readonly scheduleProvenance: () => Promise<CommittedScheduleProvenance>;
  readonly chatTitles: (scope: {
    readonly projectId: string;
    readonly worktreeId: string;
  }) => Promise<ReadonlyMap<string, string>>;
  readonly bots: () => Promise<ReadonlyMap<string, WindowHistoryBot>>;
}

const CHAT_LIST_PAGE_SIZE = 200;

const WINDOW_CHAT_READER: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-main-workflow-history',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'desktop',
  grants: ['core.chat.read'],
};

const DEFAULT_DEPS: WindowWorkflowHistoryDeps = {
  workflowLog: userWorkflowProvenanceLog,
  scheduleProvenance: async () => {
    const { getAutomationsService } = await import('../automations/service');
    return getAutomationsService().committedScheduleProvenance();
  },
  chatTitles: async (scope) => {
    const { getDesktopCanopyRuntime } =
      await import('../canopy-runtime/desktop-runtime-access');
    const titles = new Map<string, string>();
    let cursor: string | undefined;
    do {
      const page = await getDesktopCanopyRuntime().query(
        'core.chat.list',
        {
          scope: { workspaceId: scope.projectId, worktreeId: scope.worktreeId },
          pageSize: CHAT_LIST_PAGE_SIZE,
          ...(cursor ? { cursor } : {}),
        },
        { caller: WINDOW_CHAT_READER },
      );
      for (const item of page.items) titles.set(item.chatId, item.title);
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    return titles;
  },
  bots: async () => {
    const { getBotRegistryStore } = await import('../bots/store-runtime');
    const store = getBotRegistryStore();
    await store.load();
    return new Map(
      store
        .snapshot()
        .map((bot) => [
          bot.botId,
          { name: bot.name, deleted: bot.deletedAt !== null },
        ]),
    );
  },
};

export async function readWindowWorkflowHistory(
  pipelineId: string,
): Promise<WorkflowHistoryView> {
  return assembleWorkflowHistoryView(pipelineId, DEFAULT_DEPS);
}
