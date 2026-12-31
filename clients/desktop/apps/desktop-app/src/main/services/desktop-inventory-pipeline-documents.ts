import {
  buildWorktreeInventoryScopeKey,
  type DesktopInventoryPayloadMap,
} from '@canopy/protocol/desktop-inventory';
import { runWithW5Caller } from '@canopy/desktop-shared/node/work-counters';
import {
  readThroughDesktopW5Cache,
  W5_DISCOVER_REQUEST,
  w5WorkspaceFileRequest,
} from '../canopy-runtime/w5-read-cache-server';
import { worktreePublishedIdOfRow } from '@canopy/core-runtime/node/w5/worktree-publication';
import { readAllSidebarItemsSnapshot } from '../lib/sidebar-items';
import { logMainProcessError } from '../lib/main-process-logging';
import { fitPipelineListResult } from '../remote-projection/pipeline-list-budget';
import {
  createStrictPipelineListPass,
  listPipelinesStrict,
  pipelineListTargetFor,
} from './pipelines-service';
import { readWorkspaceConfigDetailed } from '../lib/workspace-persistence';

const NON_CATALOG_WORKSPACE_IDS = new Set([
  'app-advisor',
  'standalone-chat',
  'plan-explore-chat',
  'code-review-chat',
  'pipeline-editor',
]);

export interface WorktreePipelineInventoryDocument {
  scopeKey: string;
  payload: DesktopInventoryPayloadMap['pipelines'];
}

export interface WorktreePipelineInventoryRead {
  documents: WorktreePipelineInventoryDocument[];
  nonPersonalWorkspaceIds: string[];
  complete: boolean;
}

export function listWorktreePipelineInventoryDocuments(): Promise<WorktreePipelineInventoryRead> {
  return runWithW5Caller('background:inventory-sync', readInventoryDocuments);
}

async function readInventoryDocuments(): Promise<WorktreePipelineInventoryRead> {
  const {
    file: { items, warnings },
    authority,
  } = await readThroughDesktopW5Cache(W5_DISCOVER_REQUEST, () =>
    readAllSidebarItemsSnapshot(),
  );
  let complete =
    (authority === 'ok' || authority === 'absent') &&
    (!warnings || warnings.length === 0);
  const documents: WorktreePipelineInventoryDocument[] = [];
  const nonPersonalWorkspaceIds: string[] = [];
  const pipelineListPass = createStrictPipelineListPass();
  for (const item of items) {
    if (!('worktrees' in item)) continue;
    const detail = await readThroughDesktopW5Cache(
      w5WorkspaceFileRequest('manifest', item.id),
      () => readWorkspaceConfigDetailed(item.id),
    );
    if (detail.authority !== 'ok') {
      complete = false;
      continue;
    }
    if (
      detail.ownerMalformed ||
      detail.config.owner ||
      detail.config.temporary ||
      NON_CATALOG_WORKSPACE_IDS.has(item.id)
    ) {
      nonPersonalWorkspaceIds.push(item.id);
      continue;
    }
    for (const worktree of item.worktrees) {
      try {
        const { pipelines, truncated } = await listPipelinesStrict(
          pipelineListTargetFor(item, worktree.uuid),
          pipelineListPass,
        );
        documents.push({
          scopeKey: buildWorktreeInventoryScopeKey(
            item.id,
            worktreePublishedIdOfRow(worktree),
          ),
          payload: fitPipelineListResult(
            pipelines.map((pipeline) => ({
              ...pipeline,
              worktreeLocalId: worktreePublishedIdOfRow(worktree),
            })),
            { truncated },
          ),
        });
      } catch (error) {
        complete = false;
        logMainProcessError(
          `Desktop inventory pipeline read failed (${item.id}/${worktree.uuid})`,
          error,
        );
      }
    }
  }
  return { documents, complete, nonPersonalWorkspaceIds };
}
