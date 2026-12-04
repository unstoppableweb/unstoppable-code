import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  CORE_PLAN_QUERY_DEFINITIONS,
  DetectedPlanSchema,
  PLAN_GRANTS,
  type DetectedPlan,
} from '@canopy/protocol/canopy-core';
import { STANDALONE_CHAT_PROJECT_ID } from '@canopy/protocol/chat-targets';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import { validateId } from '../identifiers';
import { isErrnoException } from '../w5/maintenance-guards';
import { worktreeStorageKey } from '../w5/worktree-storage-keys';
import {
  readWorkspaceIndex,
  type WorkspaceFileRead,
} from '../workspace/read-formats';
import {
  readDetectedPlans,
  type DetectedPlansPathResolver,
} from './detected-plans-read';

export const CORE_PLAN_DETECTED_CALLER_GRANTS = [PLAN_GRANTS.read] as const;

const CHAT_SENTINEL_PROJECT_IDS = new Set([
  'plan-explore-chat',
  'code-review-chat',
  STANDALONE_CHAT_PROJECT_ID,
]);

async function readIndexFile(path: string): Promise<WorkspaceFileRead> {
  try {
    return { state: 'present', raw: await readFile(path, 'utf8') };
  } catch (error) {
    return isErrnoException(error) && error.code === 'ENOENT'
      ? { state: 'absent' }
      : { state: 'unreadable' };
  }
}

/** Whether the data root's workspace index lists `projectId` as cowork. */
export async function isCoworkProject(
  dataRoot: string,
  projectId: string,
): Promise<boolean> {
  const index = readWorkspaceIndex(
    await readIndexFile(join(dataRoot, 'workspaces', 'index.json')),
    () => undefined,
  );
  return [...index.rawEntries, ...index.unreadableEntries].some(
    (entry) => entry.id === projectId && entry.type === 'cowork',
  );
}

/**
 * The daemon's detected-plans file for a scope: the same file the desktop
 * resolves, and the same refusal for the chat sentinels. The list refuses
 * cowork projects before it reads, from the workspace index.
 */
export function createDaemonDetectedPlansPathResolver(
  dataRoot: string,
): DetectedPlansPathResolver {
  return (projectId, worktreeId) => {
    if (CHAT_SENTINEL_PROJECT_IDS.has(projectId)) {
      throw new Error('Chat sentinels do not have detected plans');
    }
    return join(
      dataRoot,
      'workspaces',
      projectId,
      'detected-plans',
      `${worktreeStorageKey(projectId, worktreeId)}.json`,
    );
  };
}

/** `core.plan.detected.list` over `dataRoot`; cowork projects have none. */
export function createCorePlanDetectedModule(options: {
  dataRoot: string;
}): RuntimeModule {
  return defineRuntimeModule({
    name: 'core.plan.detected',
    plane: 'core',
    definitions: {
      queries: {
        'core.plan.detected.list':
          CORE_PLAN_QUERY_DEFINITIONS['core.plan.detected.list'],
      },
      instructions: {},
      streams: {},
    },
    handlers: {
      queries: {
        'core.plan.detected.list': async ({ scope }) => {
          validateId(scope.projectId, 'projectId');
          validateId(scope.worktreeId, 'worktreeId');
          const detected: DetectedPlan[] = [];
          if (await isCoworkProject(options.dataRoot, scope.projectId))
            return { detected };
          for (const entry of await readDetectedPlans(
            scope.projectId,
            scope.worktreeId,
          )) {
            const parsed = DetectedPlanSchema.safeParse(entry);
            if (parsed.success) detected.push(parsed.data);
          }
          return { detected };
        },
      },
      instructions: {},
      streams: {},
    },
  });
}
