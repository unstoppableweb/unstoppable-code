import { readFile, realpath } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { validateId } from '@canopy/core-runtime/node/identifiers';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import type {
  LedgerAdvisorEntry,
  LedgerSourceStores,
} from '@canopy/core-runtime/node/ledger/source-resolver';
import {
  readEveryWorktreeRow,
  worktreeRowFor,
} from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import { parseWorkEntriesFile } from '@canopy/core-runtime/node/work-entries/codec';
import {
  readWorktreeSummaryFileFromDataRoot,
  resolveDaemonWorktreeSummaryFilePath,
} from '@canopy/core-runtime/node/worktree/summary-read';
import {
  APP_ADVISOR_PROJECT_ID,
  isBotProjectId,
} from '@canopy/protocol/chat-targets';
import {
  assertDerivedChatStorageConfined,
  assertNoSymlinkChain,
} from './chat-host-reads';
import { loadExecutionState } from './pipeline-execution-reads';

const SAFE_EXECUTION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

const ADVISOR_REGISTRY = [
  'app-workspaces',
  APP_ADVISOR_PROJECT_ID,
  'work-entries.json',
] as const;

function assertStorageKeyKnown(projectId: string, worktreeId: string): void {
  if (
    worktreeRowFor(projectId, worktreeId) === undefined &&
    readEveryWorktreeRow(projectId) === undefined
  )
    throw new Error("The project's worktree list could not be read.");
}

async function hasSummaryFile(
  dataRoot: string,
  workspacesDir: 'workspaces' | 'app-workspaces',
  projectId: string,
  worktreeId: string,
): Promise<boolean> {
  const path = resolveDaemonWorktreeSummaryFilePath(
    dataRoot,
    projectId,
    worktreeId,
    workspacesDir,
  );
  return assertNoSymlinkChain(
    dataRoot,
    relative(dataRoot, path).split(sep),
    'file',
    await realpath(dataRoot),
  );
}

export interface DaemonLedgerSourceStoresOptions {
  readonly dataRoot: string;
  readonly chats: () => Pick<ChatStateV2Repository, 'getState'> | undefined;
}

export function createDaemonLedgerSourceStores({
  dataRoot,
  chats,
}: DaemonLedgerSourceStoresOptions): LedgerSourceStores {
  return {
    readChats: async ({ projectId, worktreeId }) => {
      const repository = chats();
      if (!repository)
        throw new Error('The daemon chat state host is not ready.');
      assertStorageKeyKnown(projectId, worktreeId);
      await assertDerivedChatStorageConfined(dataRoot, {
        workspaceId: projectId,
        worktreeId,
      });
      const { tabsFile, archivesFile } = await repository.getState(
        { projectId, worktreeId },
        { chatIds: [] },
        { initializeIfMissing: false },
      );
      return {
        live: new Set(
          tabsFile.tabs
            .filter((tab) => tab.kind !== 'file')
            .map(({ id }) => id),
        ),
        archived: new Set(archivesFile.archived.map(({ tab }) => tab.id)),
      };
    },
    readAdvisorEntries: async () => {
      const present = await assertNoSymlinkChain(
        dataRoot,
        ADVISOR_REGISTRY,
        'file',
        await realpath(dataRoot),
      );
      if (!present) return [];
      const { entries } = parseWorkEntriesFile(
        await readFile(join(dataRoot, ...ADVISOR_REGISTRY), 'utf8'),
      );
      return entries.map(({ id, summary }): LedgerAdvisorEntry => ({
        id,
        listedChatIds: summary?.chats.map((chat) => chat.id) ?? [],
      }));
    },
    readKeptExecution: async (executionId) => {
      if (!SAFE_EXECUTION_ID.test(executionId)) return null;
      const state = await loadExecutionState(
        executionId,
        join(dataRoot, 'pipeline-executions'),
      );
      if (state === null) return null;
      return {
        ...(state.project_id === undefined
          ? {}
          : { projectId: state.project_id }),
        ...(state.worktree_id === undefined
          ? {}
          : { worktreeId: state.worktree_id }),
      };
    },
    readSummarySnapshot: async ({ projectId, worktreeId }, snapshotId) => {
      const ofBot = isBotProjectId(projectId);
      if (ofBot) validateId(worktreeId, 'worktreeId');
      assertStorageKeyKnown(projectId, worktreeId);
      const workspacesDir = ofBot ? 'app-workspaces' : 'workspaces';
      if (
        !(await hasSummaryFile(dataRoot, workspacesDir, projectId, worktreeId))
      )
        return null;
      const file = await readWorktreeSummaryFileFromDataRoot(
        dataRoot,
        projectId,
        worktreeId,
        { workspacesDir, wantedSnapshotId: snapshotId },
      );
      const summary = file?.history.find(
        (candidate) => candidate.snapshotId === snapshotId,
      )?.summary;
      return summary === undefined
        ? null
        : {
            title: summary.title,
            description: summary.description,
            highlights: [...summary.highlights],
            generatedAt: summary.generatedAt,
          };
    },
  };
}
