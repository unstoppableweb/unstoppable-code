import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { readWorkspaceIndex } from '@canopy/core-runtime/node/workspace/read-formats';
import type { W5FileRead } from '@canopy/core-runtime/node/w5/file-store';
import { w5IndexImagePath } from '@canopy/core-runtime/node/w5/record-image-repositories';
import {
  isPlanExploreRegistryPlanId,
  PLAN_EXPLORE_CHATS_DIR,
  planExploreLegacyFenceRefusal,
  type PlanExploreLegacyPaths,
} from '@canopy/core-runtime/node/chat/host/workspace/chat-scope-paths';
import { PLAN_EXPLORE_CHAT_PROJECT_ID } from '@canopy/protocol/chat-targets';

/**
 * CAN-9908 G7: the daemon's read-only view of Electron main's legacy plan
 * explore registry (lib/plan-explore-registry.ts, its only writer, which
 * writes no new rows), for the served-scope gate. The daemon serves a plan
 * explore scope only for a plan id with its own row, and only while
 * `plan-explore-chat` is not indexed as a user workspace. Any other answer
 * refuses, so main stays the registry's one owner.
 */
export type DaemonPlanExploreScope =
  | {
      readonly served: true;
      readonly projectId: string;
      readonly worktreeId: string;
    }
  | {
      readonly served: false;
      readonly reason: 'indexed' | 'unreadable' | 'unregistered';
    };

const REGISTRY_FILE = 'registry.json';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function own(record: Record<string, unknown>, key: string): unknown {
  return Object.prototype.hasOwnProperty.call(record, key)
    ? record[key]
    : undefined;
}

/** main's row shape (plan-explore-registry.ts `isPlanExploreTargetRef`). */
function isRow(value: unknown): value is Record<string, unknown> {
  return (
    isRecord(value) &&
    typeof own(value, 'projectId') === 'string' &&
    typeof own(value, 'worktreeId') === 'string'
  );
}

export function readDaemonPlanExploreScope(
  dataRoot: string,
  planId: string,
  readSync: (filePath: string) => W5FileRead,
): DaemonPlanExploreScope {
  if (isPlanExploreRegistryPlanId(planId))
    return { served: false, reason: 'unregistered' };
  const index = readWorkspaceIndex(
    readSync(w5IndexImagePath(join(dataRoot, 'workspaces'))),
    () => undefined,
  );
  if (
    (index.authority !== 'absent' && index.authority !== 'ok') ||
    index.rawEntriesById.has(PLAN_EXPLORE_CHAT_PROJECT_ID)
  )
    return { served: false, reason: 'indexed' };
  const read = readSync(join(dataRoot, PLAN_EXPLORE_CHATS_DIR, REGISTRY_FILE));
  if (read.state === 'absent') return { served: false, reason: 'unregistered' };
  if (read.state !== 'present') return { served: false, reason: 'unreadable' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(read.raw);
  } catch {
    return { served: false, reason: 'unreadable' };
  }
  const targets = isRecord(parsed) ? own(parsed, 'targets') : undefined;
  // main reads a damaged file as an empty registry (`parseRegistry`).
  if (
    !isRecord(parsed) ||
    own(parsed, 'version') !== 1 ||
    !isRecord(targets) ||
    !Object.values(targets).every(isRow)
  )
    return { served: false, reason: 'unregistered' };
  const row = own(targets, planId);
  if (!isRow(row)) return { served: false, reason: 'unregistered' };
  return {
    served: true,
    projectId: row.projectId as string,
    worktreeId: row.worktreeId as string,
  };
}

const exists = (path: string): boolean =>
  lstatSync(path, { throwIfNoEntry: false }) !== undefined;

/**
 * CAN-9908 G7: the shared plan explore fence (chat-scope-paths.ts
 * `planExploreLegacyFenceRefusal`) over this host's file system.
 */
export function planExploreFenceRefusal(
  dataRoot: string,
  paths: PlanExploreLegacyPaths,
  present: (path: string) => boolean = exists,
): string | null {
  return planExploreLegacyFenceRefusal(dataRoot, paths, present);
}
