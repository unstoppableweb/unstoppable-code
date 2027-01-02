import { AsyncLocalStorage } from 'node:async_hooks';
import { devNull } from 'node:os';
import { resolve } from 'node:path';
import {
  AMBIGUOUS_FILTER_DRIVER_OVERRIDES,
  archiveGitEnv,
  assertNoExternalTransformingAttributeInTrees,
  refExists,
  resolveTreeId,
  type GitCommandScope,
} from './desktop-git-tree-snapshot';

const attributeSourceStorage = new AsyncLocalStorage<
  ReadonlyMap<string, string>
>();

export function runWithGitAttributeSources<T>(
  sources: ReadonlyMap<string, string>,
  work: () => T,
): T {
  if (sources.size === 0) return work();
  return attributeSourceStorage.run(
    new Map(
      Array.from(sources, ([repoPath, source]) => [resolve(repoPath), source]),
    ),
    work,
  );
}

export function hasGitAttributeSources(): boolean {
  return attributeSourceStorage.getStore() !== undefined;
}

function isWorktreeAdd(args: readonly string[]): boolean {
  const index = args.indexOf('worktree');
  return index >= 0 && args[index + 1] === 'add';
}

function scopedAttributeSource(
  cwd: string | undefined,
  args: readonly string[],
): string | undefined {
  const sources = attributeSourceStorage.getStore();
  return sources && cwd !== undefined && isWorktreeAdd(args)
    ? sources.get(resolve(cwd))
    : undefined;
}

const WORKTREE_ADD_VALUE_OPTIONS = new Set(['-b', '-B', '--reason']);
const WORKTREE_ADD_NO_ATTACH_OPTIONS = new Set([
  '-b',
  '-B',
  '-d',
  '--detach',
  '--orphan',
]);

interface WorktreeAddStartPoint {
  attachRef?: string;
  commitish: string;
}

function worktreeAddStartPoint(args: readonly string[]): WorktreeAddStartPoint {
  const positional: string[] = [];
  let optionsEnded = false;
  let attaches = true;
  for (let index = args.indexOf('worktree') + 2; index < args.length; index++) {
    const arg = args[index];
    if (arg === undefined) break;
    if (optionsEnded || !arg.startsWith('-')) {
      positional.push(arg);
      continue;
    }
    if (arg === '--') optionsEnded = true;
    if (WORKTREE_ADD_NO_ATTACH_OPTIONS.has(arg)) attaches = false;
    if (WORKTREE_ADD_VALUE_OPTIONS.has(arg)) index++;
  }
  const commitish = positional[1];
  if (commitish === undefined) return { commitish: 'HEAD' };
  return attaches
    ? { attachRef: `refs/heads/${commitish}`, commitish }
    : { commitish };
}

function scopedCheckoutGit(attributeSource: string): GitCommandScope {
  return {
    config: [
      '-c',
      `core.attributesFile=${devNull}`,
      ...AMBIGUOUS_FILTER_DRIVER_OVERRIDES,
    ],
    env: {
      GIT_ATTR_SOURCE: attributeSource,
      GIT_ATTR_NOSYSTEM: '1',
      GIT_NO_REPLACE_OBJECTS: '1',
    },
  };
}

export function scopedWorktreeAddLaunch(
  cwd: string | undefined,
  args: string[],
): {
  args: string[];
  env: (launchEnv: NodeJS.ProcessEnv) => NodeJS.ProcessEnv;
} {
  const attributeSource = scopedAttributeSource(cwd, args);
  if (attributeSource === undefined)
    return { args, env: (launchEnv) => launchEnv };
  const scope = scopedCheckoutGit(attributeSource);
  return {
    args: [...scope.config, ...args],
    env: (launchEnv) => ({ ...archiveGitEnv(launchEnv), ...scope.env }),
  };
}

async function assertStartPointAttributes(
  repoPath: string,
  startPoint: WorktreeAddStartPoint,
  attributeSource: string,
): Promise<void> {
  const scope = scopedCheckoutGit(attributeSource);
  const checked =
    startPoint.attachRef !== undefined &&
    (await refExists(repoPath, startPoint.attachRef, scope))
      ? startPoint.attachRef
      : startPoint.commitish;
  const tree = await resolveTreeId(repoPath, checked, scope);
  if (tree === undefined) return;
  await assertNoExternalTransformingAttributeInTrees(
    repoPath,
    [tree],
    attributeSource,
    scope,
  );
}

export function assertScopedWorktreeAddAttributes(
  cwd: string | undefined,
  args: readonly string[],
): Promise<void> | undefined {
  const attributeSource = scopedAttributeSource(cwd, args);
  if (attributeSource === undefined || cwd === undefined) return undefined;
  return assertStartPointAttributes(
    cwd,
    worktreeAddStartPoint(args),
    attributeSource,
  );
}

export async function assertScopedStartPointAttributes(
  repoPath: string,
  startPoint: string | (() => Promise<string>),
): Promise<string | undefined> {
  const attributeSource = attributeSourceStorage
    .getStore()
    ?.get(resolve(repoPath));
  if (attributeSource === undefined) return undefined;
  const checked =
    typeof startPoint === 'string' ? startPoint : await startPoint();
  await assertStartPointAttributes(
    repoPath,
    { commitish: checked },
    attributeSource,
  );
  return checked;
}
