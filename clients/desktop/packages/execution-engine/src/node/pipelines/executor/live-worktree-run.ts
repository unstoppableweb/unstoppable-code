import { readFile, readdir, realpath } from 'node:fs/promises';
import * as path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import { CANOPY_JSON_ID_PATTERN } from '@canopy/protocol/canopy-json';
import { isKnownOrphanedExecution } from './owner-fence';

export interface WorktreeRunScope {
  readonly workspaceId: string;
  readonly worktreeReferences: readonly string[];
  readonly root: string;
}

export interface LiveWorktreeRun {
  readonly id: string;
  readonly name: string;
}

export class SavedRunsUnreadableError extends Error {
  public constructor(
    public readonly kind: 'folder' | 'run',
    public readonly path: string,
  ) {
    super(`Couldn't read the saved workflow ${kind} at ${path}`);
    this.name = 'SavedRunsUnreadableError';
  }
}

const NOT_RUNNING = new Set(['success', 'failure', 'cancelled', 'paused']);
const SCAN_CONCURRENCY = 8;
const READ_RETRY_DELAYS_MS = [20, 50, 100] as const;
const READ_RETRY_CODES: readonly unknown[] = ['EPERM', 'EACCES', 'EBUSY'];

const SavedRunStatusSchema = z.object({ status: z.string() });

const SavedRunSchema = z.object({
  owner_pid: z.number().optional(),
  owner_start_identity: z.string().optional(),
  owner_lease_epoch: z.number().optional(),
  parent_execution_id: z.string().optional(),
  pipeline_id: z.string().optional(),
  pipeline_snapshot: z.object({ name: z.string().optional() }).optional(),
  cwd: z.string(),
  repo_path: z.string().optional(),
  execution_checkout_root: z.string().nullish(),
  project_id: z.string().optional(),
  worktree_id: z.string().optional(),
  target: z
    .object({
      path: z.string().optional(),
      workspace_id: z.string().optional(),
      worktree_id: z.string().optional(),
    })
    .optional(),
});

type SavedRun = z.infer<typeof SavedRunSchema>;

function errorCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null
    ? Reflect.get(error, 'code')
    : undefined;
}

async function readSavedRun(
  filePath: string,
  signal: AbortSignal,
): Promise<string | null> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await readFile(filePath, { encoding: 'utf8', signal });
    } catch (error) {
      const code = errorCode(error);
      if (code === 'ENOENT') return null;
      const delay = READ_RETRY_DELAYS_MS[attempt];
      if (delay === undefined || !READ_RETRY_CODES.includes(code)) throw error;
      await sleep(delay, undefined, { signal });
    }
  }
}

async function canonicalPath(value: string): Promise<string> {
  const missing: string[] = [];
  let current = path.resolve(value);
  for (;;) {
    try {
      return path.join(await realpath(current), ...missing);
    } catch (error) {
      const code = errorCode(error);
      const parent = path.dirname(current);
      if ((code !== 'ENOENT' && code !== 'ENOTDIR') || parent === current)
        throw error;
      missing.unshift(path.basename(current));
      current = parent;
    }
  }
}

function namesWorktree(run: SavedRun, scope: WorktreeRunScope): boolean {
  return [
    [run.project_id, run.worktree_id],
    [run.target?.workspace_id, run.target?.worktree_id],
  ].some(
    ([workspaceId, worktreeId]) =>
      workspaceId === scope.workspaceId &&
      worktreeId !== undefined &&
      scope.worktreeReferences.includes(worktreeId),
  );
}

function isInside(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return (
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

async function runsInside(run: SavedRun, root: string): Promise<boolean> {
  const folders = new Set(
    [
      run.cwd,
      run.repo_path,
      run.target?.path,
      run.execution_checkout_root,
    ].filter((folder) => typeof folder === 'string'),
  );
  for (const folder of folders)
    if (
      isInside(root, folder) ||
      isInside(await canonicalPath(root), await canonicalPath(folder))
    )
      return true;
  return false;
}

async function readLiveRun(
  filePath: string,
  scope: WorktreeRunScope,
  signal: AbortSignal,
): Promise<SavedRun | null> {
  const text = await readSavedRun(filePath, signal);
  if (text === null) return null;
  const document: unknown = JSON.parse(text);
  if (NOT_RUNNING.has(SavedRunStatusSchema.parse(document).status)) return null;
  const owner = SavedRunSchema.pick({
    owner_pid: true,
    owner_start_identity: true,
    owner_lease_epoch: true,
  }).parse(document);
  if (
    owner.owner_lease_epoch !== undefined ||
    owner.owner_pid === process.pid ||
    (await isKnownOrphanedExecution(owner))
  )
    return null;
  const run = SavedRunSchema.parse(document);
  return namesWorktree(run, scope) || (await runsInside(run, scope.root))
    ? run
    : null;
}

export async function findLiveWorktreeRun(
  executionsDir: string,
  scope: WorktreeRunScope,
  signal: AbortSignal,
): Promise<LiveWorktreeRun | null> {
  let ids: string[];
  try {
    ids = (await readdir(executionsDir, { withFileTypes: true }))
      .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
      .map((entry) => entry.name.slice(0, -'.json'.length))
      .filter((id) => CANOPY_JSON_ID_PATTERN.test(id));
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return null;
    throw new SavedRunsUnreadableError('folder', executionsDir);
  }
  const found: {
    parent?: LiveWorktreeRun;
    child?: LiveWorktreeRun;
    unreadable?: SavedRunsUnreadableError;
  } = {};
  const remaining = ids.values();
  const scan = async (): Promise<void> => {
    for (const id of remaining) {
      signal.throwIfAborted();
      if (found.parent) return;
      const filePath = path.join(executionsDir, `${id}.json`);
      try {
        const run = await readLiveRun(filePath, scope, signal);
        if (run === null) continue;
        const live = {
          id,
          name: run.pipeline_snapshot?.name || run.pipeline_id || id,
        };
        if (run.parent_execution_id === undefined) found.parent = live;
        else found.child ??= live;
      } catch {
        signal.throwIfAborted();
        found.unreadable ??= new SavedRunsUnreadableError('run', filePath);
      }
    }
  };
  await Promise.all(Array.from({ length: SCAN_CONCURRENCY }, scan));
  const live = found.parent ?? found.child;
  if (live) return live;
  if (found.unreadable) throw found.unreadable;
  return null;
}
