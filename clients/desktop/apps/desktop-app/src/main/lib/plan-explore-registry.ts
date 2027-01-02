import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { readFileSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  isSavedWorktreeReference,
  worktreeIdForSavedReference,
} from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import { getPlanExploreRegistryFilePath } from './paths';
import { isRecord } from './type-guards';

export interface PlanExploreTargetRef {
  projectId: string;
  worktreeId: string;
}

interface PlanExploreRegistryFile {
  version: 1;
  targets: Record<string, PlanExploreTargetRef>;
}

function isPlanExploreTargetRef(value: unknown): value is PlanExploreTargetRef {
  return (
    isRecord(value) &&
    typeof value.projectId === 'string' &&
    typeof value.worktreeId === 'string'
  );
}

export function isPlanExploreRegistryFile(
  value: unknown,
): value is PlanExploreRegistryFile {
  if (!isRecord(value) || value.version !== 1 || !isRecord(value.targets)) {
    return false;
  }
  return Object.values(value.targets).every(isPlanExploreTargetRef);
}

function emptyRegistry(): PlanExploreRegistryFile {
  return { version: 1, targets: {} };
}

function parseRegistry(raw: string): PlanExploreRegistryFile {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (isPlanExploreRegistryFile(parsed)) {
      return parsed;
    }
  } catch {}
  return emptyRegistry();
}

let cachedRegistry: {
  filePath: string;
  mtimeMs: number;
  file: PlanExploreRegistryFile;
} | null = null;

async function readRegistry(): Promise<PlanExploreRegistryFile> {
  try {
    const raw = await readFile(getPlanExploreRegistryFilePath(), 'utf8');
    return parseRegistry(raw);
  } catch {
    return emptyRegistry();
  }
}

let registryWriteQueue: Promise<unknown> = Promise.resolve();

function withRegistryWriteLock<T>(operation: () => Promise<T>): Promise<T> {
  const run = registryWriteQueue.then(operation, operation);
  registryWriteQueue = run.catch(() => undefined);
  return run;
}

async function writeRegistry(next: PlanExploreRegistryFile): Promise<void> {
  const filePath = getPlanExploreRegistryFilePath();
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, JSON.stringify(next, null, 2), 'utf8');
  cachedRegistry = null;
}

function canonicalWorktreeId(ref: PlanExploreTargetRef): string {
  return worktreeIdForSavedReference(ref.projectId, ref.worktreeId);
}

export function isSamePlanExploreScope(
  a: PlanExploreTargetRef,
  b: PlanExploreTargetRef,
): boolean {
  if (a.projectId !== b.projectId) return false;
  if (a.worktreeId === b.worktreeId) return true;
  const aId = canonicalWorktreeId(a);
  const bId = canonicalWorktreeId(b);
  return (
    aId === bId ||
    isSavedWorktreeReference(b.projectId, bId, a.worktreeId) ||
    isSavedWorktreeReference(a.projectId, aId, b.worktreeId)
  );
}

function withCurrentWorktreeId(
  ref: PlanExploreTargetRef,
): PlanExploreTargetRef {
  const worktreeId = worktreeIdForSavedReference(ref.projectId, ref.worktreeId);
  return worktreeId === ref.worktreeId ? ref : { ...ref, worktreeId };
}

export type StrictPlanExploreTargetRead =
  | { readonly status: 'ok'; readonly target: PlanExploreTargetRef | null }
  | { readonly status: 'unverified' };

export async function readPlanExploreTargetStrict(
  planId: string,
): Promise<StrictPlanExploreTargetRead> {
  let raw: string;
  try {
    raw = await readFile(getPlanExploreRegistryFilePath(), 'utf8');
  } catch (error) {
    return isRecord(error) && error.code === 'ENOENT'
      ? { status: 'ok', target: null }
      : { status: 'unverified' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { status: 'unverified' };
  }
  if (!isPlanExploreRegistryFile(parsed)) return { status: 'unverified' };
  const target = ownTarget(parsed, planId);
  return {
    status: 'ok',
    target: target ? withCurrentWorktreeId(target) : null,
  };
}

export async function getPlanExploreTarget(
  planId: string,
  expected?: PlanExploreTargetRef,
): Promise<PlanExploreTargetRef | null> {
  const file = await readRegistry();
  const target = ownTarget(file, planId);
  if (target && expected && !isSamePlanExploreScope(target, expected)) {
    return null;
  }
  return target ? withCurrentWorktreeId(target) : null;
}

function ownTarget(
  file: PlanExploreRegistryFile,
  planId: string,
): PlanExploreTargetRef | null {
  return Object.prototype.hasOwnProperty.call(file.targets, planId)
    ? file.targets[planId]
    : null;
}

export function getPlanExploreTargetSync(
  planId: string,
): PlanExploreTargetRef | null {
  const filePath = getPlanExploreRegistryFilePath();
  let mtimeMs: number;
  try {
    mtimeMs = statSync(filePath).mtimeMs;
  } catch {
    cachedRegistry = null;
    return null;
  }

  if (
    !cachedRegistry ||
    cachedRegistry.filePath !== filePath ||
    cachedRegistry.mtimeMs !== mtimeMs
  ) {
    try {
      const raw = readFileSync(filePath, 'utf8');
      cachedRegistry = { filePath, mtimeMs, file: parseRegistry(raw) };
    } catch {
      cachedRegistry = null;
      return null;
    }
  }

  const target = ownTarget(cachedRegistry.file, planId);
  return target ? withCurrentWorktreeId(target) : null;
}

export function hasPlanExploreTargetRowSync(planId: string): boolean {
  return getPlanExploreTargetSync(planId) !== null;
}

export type RemovePlanExploreTargetResult =
  | 'removed'
  | 'absent'
  | 'other-scope';

export async function removePlanExploreTarget(
  planId: string,
  owner: PlanExploreTargetRef,
): Promise<RemovePlanExploreTargetResult> {
  return withRegistryWriteLock(async () => {
    const current = await readRegistry();
    const existing = current.targets[planId];
    if (!existing) {
      return 'absent';
    }
    if (!isSamePlanExploreScope(existing, owner)) {
      return 'other-scope';
    }
    await writeRegistry({
      version: 1,
      targets: Object.fromEntries(
        Object.entries(current.targets).filter(([id]) => id !== planId),
      ),
    });
    return 'removed';
  });
}

export async function listPlanExploreTargetIdsForScope(
  owner: PlanExploreTargetRef,
): Promise<string[]> {
  const file = await readRegistry();
  return Object.entries(file.targets)
    .filter(([, ref]) => isSamePlanExploreScope(ref, owner))
    .map(([planId]) => planId);
}

export async function transferPlanExploreTargets(
  from: PlanExploreTargetRef,
  to: PlanExploreTargetRef,
): Promise<string[]> {
  return withRegistryWriteLock(async () => {
    const current = await readRegistry();
    const moved: string[] = [];
    const targets: Record<string, PlanExploreTargetRef> = {};
    for (const [planId, ref] of Object.entries(current.targets)) {
      if (isSamePlanExploreScope(ref, from)) {
        moved.push(planId);
        targets[planId] = {
          projectId: to.projectId,
          worktreeId: to.worktreeId,
        };
      } else {
        targets[planId] = ref;
      }
    }
    if (moved.length > 0) {
      await writeRegistry({ version: 1, targets });
    }
    return moved;
  });
}
