import {
  recordGitCommitTelemetry,
  recordPullRequestOpenedTelemetry,
} from './desktop-telemetry';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import type {
  PrDiffSnapshot,
  RepoPrTrackingData,
  SplitPlan,
  SplitPlanChild,
  SplitPrChild,
  SplitPrExecutionErrorCode,
  SplitPrMap,
  SplitPrPhase,
  SplitPrProgressEvent,
} from '@canopy/desktop-shared/types/github';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import type { HunkRun } from '@canopy/desktop-shared/node/lib/pr-split-diff';
import {
  buildPatchFromRuns,
  computeChildBaseDiffU0,
  matchRunsToOriginalHunks,
  planChildCarve,
} from '@canopy/desktop-shared/node/lib/pr-split-diff';
import {
  deriveSplitBranchNames,
  topologicalChildOrder,
  validateSplitPlan,
} from '@canopy/desktop-shared/lib/pr-split-plan';
import { getEnhancedEnv } from '@canopy/execution-engine/pipelines/config-paths';
import { findExecutableOnPath } from '@canopy/execution-engine/node/lib/path-lookup';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  isSafeWorkerGitRelativePath,
  isSafeWorkerGitRevision,
  WORKER_GIT_PATCH_MAX_CHARS,
  WorkerGitCheckoutScopeSchema,
  type WorkerGitCheckoutScope,
} from '@canopy/protocol/canopy-core';
import {
  routeCoreCheckoutClean,
  routeCoreCheckoutPathsRemove,
  routeCoreCheckoutPathsRestore,
  routeCoreCheckoutReset,
  routeCorePatchApply,
} from '../canopy-runtime/daemon-checkout-write-route';
import {
  addDetachedWorktree,
  applyIndexPatch,
  checkoutBranch,
  checkoutPathsFromRef,
  cleanUntrackedFiles,
  commitWithMessage,
  createBranchWithEmptyCommit,
  doesRemoteBranchExist,
  fetchOrigin,
  getCheckedOutBranch,
  getTreeSha,
  hasOriginBranchRefConflict,
  hasUncommittedChanges,
  isAncestor,
  isBranchNameAvailable,
  mergeBranch,
  pushNamedBranch,
  removeGitWorktree,
  removePaths,
  resetHardTo,
  resolveExactRefSha,
  resolveRefSha,
  stageAllChanges,
} from './git';
import {
  closePrForRepo,
  createPrForRepo,
  fetchRepoPrTrackingData,
  listOpenPrsBasedOnBranchForRepo,
  updatePrBaseBranchForRepo,
  updatePrBodyForRepo,
} from './github-pr';
import { getCommitLog, getFullDiff } from './git';
import { generatePrContent } from './github-pr-generator';
import { readPreferencesFile } from './preferences-store';
import { resolveWorktreeCwd } from './resolve-worktree';
import { readSplitPrMap, writeSplitPrMap } from './split-pr-persistence';
import { createSingleRepoWorktree } from './worktree-service';
import { sendToWindow } from './window-send';
import { runProjectWorktreePostCreateSetup } from './project-worktree-runtime';
import { readWorkspaceConfig } from './workspace-persistence';
import { observeWorktreeGit } from './worktree-git-observations';
import type { BrowserWindow } from 'electron';
import { settleAll } from '@canopy/desktop-shared/node/lib/detached-work';
import { worktreeIdForSavedReference } from '@canopy/core-runtime/node/w5/worktree-storage-keys';

const VERIFY_TAIL_MAX_CHARS = 4000;
const VERIFY_MAX_BUFFER_BYTES = 1024 * 1024 * 16;

export class CarveError extends Error {
  readonly file: string;
  readonly hunkHeaders: string[];

  constructor(message: string, file: string, hunkHeaders: string[]) {
    super(message);
    this.name = 'CarveError';
    this.file = file;
    this.hunkHeaders = hunkHeaders;
  }
}

export class CarveAbortError extends Error {
  constructor(message = 'Carve aborted') {
    super(message);
    this.name = 'AbortError';
  }
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    throw new CarveAbortError();
  }
}

export interface SplitterDeps {
  recordGitCommitTelemetry: typeof recordGitCommitTelemetry;
  recordPullRequestOpenedTelemetry: typeof recordPullRequestOpenedTelemetry;
  createWorktree: (opts: {
    workspaceId: string;
    branchName: string;
    baseBranch: string;
    startPostCreateSetup: boolean;
  }) => Promise<{ id: string }>;
  runWorktreeSetup: (
    worktreeId: string,
    signal: AbortSignal,
  ) => Promise<{
    status: 'completed' | 'failed' | 'skipped';
    detail?: string;
  }>;
  setWorktreeGrouping: (
    workspaceId: string,
    worktreeId: string,
  ) => Promise<void>;
  createPr: typeof createPrForRepo;
  closePr: (
    repoPath: string,
    prNumber: number,
    comment?: string,
  ) => Promise<void>;
  updatePrBody: typeof updatePrBodyForRepo;
  listOpenPrsBasedOnBranch: typeof listOpenPrsBasedOnBranchForRepo;
  updatePrBase: typeof updatePrBaseBranchForRepo;
  updateOriginalWorktree: (
    workspaceId: string,
    worktreeId: string,
    patch: { branchName: string; trackedBaseBranch: string },
  ) => Promise<void>;
  readMap: (
    workspaceId: string,
    worktreeId: string,
  ) => Promise<SplitPrMap | null>;
  writeMap: (
    workspaceId: string,
    worktreeId: string,
    map: SplitPrMap,
  ) => Promise<boolean>;
  runVerifyCommand: (
    cwd: string,
    command: string,
    signal: AbortSignal,
  ) => Promise<{ exitCode: number; tail: string }>;
  resolveChildWorktreePath: (worktreeId: string) => Promise<string>;
  resolveOriginalWorktreePath: (worktreeId: string) => Promise<string>;
  fetchPrData: (
    repoPath: string,
    branchName?: string,
  ) => Promise<RepoPrTrackingData>;
  generateChildPrContent: (args: {
    worktreePath: string;
    branchName: string;
    baseBranch: string;
  }) => Promise<{ title: string; body: string } | null>;
  validatePlan: typeof validateSplitPlan;
}

const POSIX_VERIFY_ENV_KEYS = ['HOME', 'TMPDIR', 'LANG'] as const;

const WINDOWS_VERIFY_ENV_KEYS = [
  'SystemRoot',
  'windir',
  'ComSpec',
  'PATHEXT',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'TEMP',
  'TMP',
  'LANG',
] as const;

export function buildVerifyEnv(): Record<string, string> {
  const env: Record<string, string> = {};

  const enhanced = getEnhancedEnv({
    environment: false,
    includeCanopySecrets: false,
  });
  const resolvedPath = enhanced.PATH;
  if (resolvedPath) {
    env.PATH = resolvedPath;
  }

  const keys =
    process.platform === 'win32'
      ? WINDOWS_VERIFY_ENV_KEYS
      : POSIX_VERIFY_ENV_KEYS;
  for (const key of keys) {
    const value = process.env[key];
    if (value !== undefined) {
      env[key] = value;
    }
  }

  return env;
}

export interface VerifyShellSpec {
  file: string;
  args: string[];
  windowsVerbatimArguments?: boolean;
}

const CMD_REJECTED_CHARACTERS_MESSAGE =
  'Verify command contains "%" or a newline, which cannot be safely passed through cmd.exe (environment variables would be expanded or the command line would be truncated). Install PowerShell 7 (pwsh.exe) or rewrite the command to avoid these characters.';

export function resolveVerifyShellSpec(command: string): VerifyShellSpec {
  if (process.platform === 'win32') {
    const pwsh = findExecutableOnPath('pwsh.exe');
    if (pwsh) {
      return {
        file: pwsh,
        args: ['-NoProfile', '-NonInteractive', '-Command', command],
      };
    }
    if (
      command.includes('%') ||
      command.includes('\n') ||
      command.includes('\r')
    ) {
      throw new Error(CMD_REJECTED_CHARACTERS_MESSAGE);
    }
    const cmd = process.env.ComSpec || 'cmd.exe';
    return {
      file: cmd,
      args: ['/d', '/s', '/c', `"${command}"`],
      windowsVerbatimArguments: true,
    };
  }
  return { file: '/bin/sh', args: ['-c', command] };
}

function tailString(text: string, maxChars: number): string {
  return text.length > maxChars ? text.slice(text.length - maxChars) : text;
}

function defaultRunVerifyCommand(
  cwd: string,
  command: string,
  signal: AbortSignal,
): Promise<{ exitCode: number; tail: string }> {
  let shellSpec: VerifyShellSpec;
  try {
    shellSpec = resolveVerifyShellSpec(command);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return Promise.resolve({ exitCode: 1, tail: detail });
  }

  return new Promise((resolvePromise) => {
    let combined = '';
    let settled = false;

    const child = execFile(
      shellSpec.file,
      shellSpec.args,
      {
        cwd,
        env: buildVerifyEnv(),
        maxBuffer: VERIFY_MAX_BUFFER_BYTES,
        windowsHide: process.platform === 'win32',
        windowsVerbatimArguments: shellSpec.windowsVerbatimArguments,
      },
      (error, stdout, stderr) => {
        signal.removeEventListener('abort', onAbort);
        combined += `${stdout ?? ''}${stderr ?? ''}`;
        const tail = tailString(combined, VERIFY_TAIL_MAX_CHARS);
        if (settled) {
          return;
        }
        settled = true;
        const exitCode =
          error && typeof error.code === 'number' ? error.code : error ? 1 : 0;
        resolvePromise({ exitCode, tail });
      },
    );

    const onAbort = (): void => {
      child.kill('SIGTERM');
    };

    if (signal.aborted) {
      child.kill('SIGTERM');
    } else {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

export function buildDefaultSplitterDeps(
  workspaceId: string,
  originalWorktreeId: string,
  getWindow: () => BrowserWindow | null = () => null,
  closePr: SplitterDeps['closePr'] = closePrForRepo,
): SplitterDeps {
  const notifyWorktreesUpdated = (eventWorkspaceId: string): void => {
    const window = getWindow();
    if (!window) {
      return;
    }
    sendToWindow(window, IPC_CHANNELS.workspaceWorktreesUpdated, {
      workspaceId: eventWorkspaceId,
    });
  };
  return {
    createWorktree: async (opts): Promise<{ id: string }> => {
      const response = await createSingleRepoWorktree({
        workspaceId: opts.workspaceId,
        branchName: opts.branchName,
        baseBranch: opts.baseBranch,
        startPostCreateSetup: opts.startPostCreateSetup,
      });
      notifyWorktreesUpdated(opts.workspaceId);
      return { id: response.id };
    },
    runWorktreeSetup: async (
      worktreeId: string,
      signal: AbortSignal,
    ): Promise<{
      status: 'completed' | 'failed' | 'skipped';
      detail?: string;
    }> => {
      const config = await readWorkspaceConfig(workspaceId);
      if (config.type !== 'single-repo' || !config.repoPath) {
        return { status: 'skipped' };
      }
      return runProjectWorktreePostCreateSetup({
        projectId: workspaceId,
        worktreeId,
        project: { repoPath: config.repoPath, scripts: config.scripts },
        getWindow,
        signal,
      });
    },
    setWorktreeGrouping: async (
      wsId: string,
      worktreeId: string,
    ): Promise<void> => {
      await observeWorktreeGit({
        kind: 'split-child-grouping',
        workspaceId: wsId,
        worktreeId,
      });
      notifyWorktreesUpdated(wsId);
    },
    recordGitCommitTelemetry,
    recordPullRequestOpenedTelemetry,
    createPr: createPrForRepo,
    closePr,
    updatePrBody: updatePrBodyForRepo,
    listOpenPrsBasedOnBranch: listOpenPrsBasedOnBranchForRepo,
    updatePrBase: updatePrBaseBranchForRepo,
    updateOriginalWorktree: async (
      wsId: string,
      worktreeId: string,
      patch: { branchName: string; trackedBaseBranch: string },
    ): Promise<void> => {
      await observeWorktreeGit({
        kind: 'split-original-retarget',
        workspaceId: wsId,
        worktreeId,
        branchName: patch.branchName,
        trackedBaseBranch: patch.trackedBaseBranch,
      });
      notifyWorktreesUpdated(wsId);
    },
    readMap: readSplitPrMap,
    writeMap: writeSplitPrMap,
    runVerifyCommand: defaultRunVerifyCommand,
    resolveChildWorktreePath: (worktreeId: string): Promise<string> =>
      Promise.resolve(resolveWorktreeCwd(workspaceId, worktreeId)),
    resolveOriginalWorktreePath: (worktreeId: string): Promise<string> =>
      Promise.resolve(resolveWorktreeCwd(workspaceId, worktreeId)),
    fetchPrData: async (
      repoPath: string,
      branchName?: string,
    ): Promise<RepoPrTrackingData> => {
      const branch = branchName ?? (await getCheckedOutBranch(repoPath));
      if (!branch) {
        throw new SplitPrExecutionError(
          'Cannot split a detached HEAD; check out the PR branch first',
        );
      }
      return fetchRepoPrTrackingData(repoPath, branch, { priority: 'high' });
    },
    generateChildPrContent: async (args: {
      worktreePath: string;
      branchName: string;
      baseBranch: string;
    }): Promise<{ title: string; body: string } | null> => {
      try {
        const prefs = await readPreferencesFile();
        const prGenerationModel = prefs.prGenerationModel;
        const [diff, commitLog] = await settleAll([
          getFullDiff(args.worktreePath, args.baseBranch),
          getCommitLog(args.worktreePath, args.baseBranch),
        ]);
        if (!diff.trim() && !commitLog.trim()) {
          return null;
        }
        const content = await generatePrContent({
          repoPath: args.worktreePath,
          branchName: args.branchName,
          baseBranch: args.baseBranch,
          diff,
          commitLog,
          model: prGenerationModel,
          thinkingLevel: prefs.prGenerationThinkingLevel,
          instructions: prefs.prInstructions,
          instructionMode: prefs.prInstructionMode,
          pluginSelections: prefs.prGenerationPluginSelections,
          auditContext: {
            projectId: workspaceId,
            worktreeId: originalWorktreeId,
            repoLabel: basename(args.worktreePath),
          },
        });
        return { title: content.title, body: content.body };
      } catch {
        return null;
      }
    },
    validatePlan: validateSplitPlan,
  };
}

export interface CarveChildResult {
  commitSha: string;
  verify: { status: 'green' | 'red' | 'skipped'; tail?: string };
}

export async function carveChild(args: {
  repoPath: string;
  childBaseRef: string;
  headSha: string;
  child: SplitPlanChild;
  snapshot: PrDiffSnapshot;
  buildTestCommand: string;
  commitMessage: string;
  signal: AbortSignal;
  deps: Pick<SplitterDeps, 'runVerifyCommand'>;
  scope?: WorkerGitCheckoutScope;
  onVerifyStart?: () => void;
  onCommitted?: () => void;
}): Promise<CarveChildResult> {
  const {
    repoPath,
    childBaseRef,
    headSha,
    child,
    snapshot,
    buildTestCommand,
    commitMessage,
    signal,
    deps,
    scope,
    onVerifyStart,
  } = args;

  throwIfAborted(signal);

  await assertCleanAtChildBase(repoPath, childBaseRef);

  const plan = planChildCarve(child, snapshot);

  try {
    await applyWholeFiles(repoPath, headSha, plan.wholeFiles, scope, signal);

    throwIfAborted(signal);

    await applyHunkFiles({
      repoPath,
      childBaseRef,
      headSha,
      hunkFiles: plan.hunkFiles,
      snapshot,
      signal,
      ...(scope ? { scope } : {}),
    });

    await stageAllChanges(repoPath);
    const commitSha = await commitWithMessage(repoPath, commitMessage);
    args.onCommitted?.();

    throwIfAborted(signal);

    const verify = await runVerify(
      repoPath,
      buildTestCommand,
      signal,
      deps.runVerifyCommand,
      onVerifyStart,
    );

    return { commitSha, verify };
  } catch (error) {
    await bestEffortRestore(repoPath, childBaseRef, scope);

    if (error instanceof CarveAbortError || error instanceof CarveError) {
      throw error;
    }
    if (
      error instanceof CanopyOperationError &&
      error.payload.kind === 'cancelled'
    ) {
      throw new CarveAbortError();
    }
    throw new CarveError(
      error instanceof Error ? error.message : String(error),
      '',
      [],
    );
  }
}

async function assertCleanAtChildBase(
  repoPath: string,
  childBaseRef: string,
): Promise<void> {
  await assertCleanAtRef(repoPath, childBaseRef, {
    expectedDescription: 'the child base',
    operation: 'carving',
  });
}

async function assertCleanAtRef(
  repoPath: string,
  expectedRef: string,
  context: { expectedDescription: string; operation: string },
): Promise<void> {
  if (await hasUncommittedChanges(repoPath)) {
    throw new CarveError(
      `Worktree at "${repoPath}" is not clean; commit or discard uncommitted changes before retrying ${context.operation}`,
      '',
      [],
    );
  }

  const [headSha, expectedSha] = await settleAll([
    resolveRefSha(repoPath, 'HEAD'),
    resolveRefSha(repoPath, expectedRef),
  ]);
  if (headSha !== expectedSha) {
    throw new CarveError(
      `Worktree at "${repoPath}" is not checked out at ${context.expectedDescription} (HEAD is "${headSha}", expected "${expectedRef}" ("${expectedSha}")); refusing to continue ${context.operation} against the wrong commit`,
      '',
      [],
    );
  }
}

async function applyWholeFiles(
  repoPath: string,
  headSha: string,
  wholeFiles: { path: string; kind: string; oldPath?: string }[],
  scope?: WorkerGitCheckoutScope,
  signal?: AbortSignal,
): Promise<void> {
  const removePath = async (targetPath: string): Promise<void> => {
    if (scope && isSafeWorkerGitRelativePath(targetPath)) {
      await routeCoreCheckoutPathsRemove(
        { scope, paths: [targetPath] },
        () => removePaths(repoPath, [targetPath]),
        signal,
      );
      return;
    }
    await removePaths(repoPath, [targetPath]);
  };
  const restorePath = async (targetPath: string): Promise<void> => {
    if (
      scope &&
      isSafeWorkerGitRevision(headSha) &&
      isSafeWorkerGitRelativePath(targetPath)
    ) {
      await routeCoreCheckoutPathsRestore(
        { scope, ref: headSha, paths: [targetPath] },
        () => checkoutPathsFromRef(repoPath, headSha, [targetPath]),
        signal,
      );
      return;
    }
    await checkoutPathsFromRef(repoPath, headSha, [targetPath]);
  };
  for (const file of wholeFiles) {
    if (file.kind === 'deleted') {
      await removePath(file.path);
      continue;
    }
    if (file.kind === 'renamed') {
      if (file.oldPath) {
        await removePath(file.oldPath);
      }
      await restorePath(file.path);
      continue;
    }
    await restorePath(file.path);
  }
}

async function applyHunkFiles(params: {
  repoPath: string;
  childBaseRef: string;
  headSha: string;
  hunkFiles: { path: string; ownedHunkIndices: number[] }[];
  snapshot: PrDiffSnapshot;
  signal: AbortSignal;
  scope?: WorkerGitCheckoutScope;
}): Promise<void> {
  const {
    repoPath,
    childBaseRef,
    headSha,
    hunkFiles,
    snapshot,
    signal,
    scope,
  } = params;
  if (hunkFiles.length === 0) {
    return;
  }

  const paths = hunkFiles.map((f) => f.path);
  const recomputed = await computeChildBaseDiffU0(
    repoPath,
    childBaseRef,
    headSha,
    paths,
  );
  const recomputedByPath = new Map(recomputed.map((f) => [f.path, f]));
  const snapshotByPath = new Map(snapshot.files.map((f) => [f.path, f]));

  for (const hunkFile of hunkFiles) {
    throwIfAborted(signal);

    const recomputedFile = recomputedByPath.get(hunkFile.path);
    const snapshotFile = snapshotByPath.get(hunkFile.path);
    if (!recomputedFile || !snapshotFile) {
      continue;
    }

    const match = matchRunsToOriginalHunks(recomputedFile, snapshotFile);
    if (!match.ok) {
      throw new CarveError(
        `${match.reason} in ${match.file}: ${match.detail}`,
        match.file,
        [match.runHeader],
      );
    }

    const owned = new Set(hunkFile.ownedHunkIndices);
    const selected: HunkRun[] = match.runs.filter((run) =>
      owned.has(run.ownerHunkIndex),
    );
    if (selected.length === 0) {
      continue;
    }

    const patch = buildPatchFromRuns(
      hunkFile.path,
      snapshotFile.oldPath,
      selected,
    );
    if (
      scope &&
      patch.length > 0 &&
      patch.length <= WORKER_GIT_PATCH_MAX_CHARS &&
      !patch.includes('\0')
    ) {
      await routeCorePatchApply(
        { scope, patch, mode: 'index', unidiffZero: true },
        async () => {
          await applyIndexPatch(repoPath, patch, { unidiffZero: true });
          return { appliedWithConflicts: false };
        },
        signal,
      );
    } else {
      await applyIndexPatch(repoPath, patch, { unidiffZero: true });
    }
  }
}

async function runVerify(
  repoPath: string,
  buildTestCommand: string,
  signal: AbortSignal,
  runVerifyCommand: SplitterDeps['runVerifyCommand'],
  onVerifyStart?: () => void,
): Promise<CarveChildResult['verify']> {
  if (buildTestCommand.trim().length === 0) {
    return { status: 'skipped' };
  }
  onVerifyStart?.();
  const result = await runVerifyCommand(repoPath, buildTestCommand, signal);
  throwIfAborted(signal);
  if (result.exitCode === 0) {
    return { status: 'green' };
  }
  return { status: 'red', tail: result.tail };
}

async function bestEffortRestore(
  repoPath: string,
  childBaseRef: string,
  scope?: WorkerGitCheckoutScope,
): Promise<void> {
  try {
    if (scope && isSafeWorkerGitRevision(childBaseRef)) {
      await routeCoreCheckoutReset({ scope, ref: childBaseRef }, () =>
        resetHardTo(repoPath, childBaseRef),
      );
      await routeCoreCheckoutClean({ scope }, () =>
        cleanUntrackedFiles(repoPath),
      );
      return;
    }
    await resetHardTo(repoPath, childBaseRef);
    await cleanUntrackedFiles(repoPath);
  } catch {}
}

const INTEGRATION_INIT_MESSAGE =
  'chore: initialize split PR integration branch';
const RED_VERIFY_STATUS: SplitPrChild['verifyStatus'] = 'red';

export type { SplitPrExecutionErrorCode };

export class SplitPrExecutionError extends Error {
  readonly childIndex?: number;
  readonly verifyTail?: string;
  readonly code?: SplitPrExecutionErrorCode;

  constructor(
    message: string,
    options: {
      childIndex?: number;
      verifyTail?: string;
      code?: SplitPrExecutionErrorCode;
    } = {},
  ) {
    super(message);
    this.name = 'SplitPrExecutionError';
    this.childIndex = options.childIndex;
    this.verifyTail = options.verifyTail;
    this.code = options.code;
  }
}

export function computePlanFingerprint(
  plan: SplitPlan,
  branchNames: ReturnType<typeof deriveSplitBranchNames>,
): string {
  const children = plan.children
    .slice()
    .sort((a, b) => a.index - b.index)
    .map((child) => ({
      index: child.index,
      type: child.type,
      dependsOn: [...child.dependsOn].sort((a, b) => a - b),
      changes: child.changes
        .slice()
        .sort((a, b) => a.file.localeCompare(b.file))
        .map((change) => ({
          file: change.file,
          hunks:
            change.hunks === 'all'
              ? 'all'
              : [...change.hunks].sort((a, b) => a - b),
        })),
      renames: child.renames
        .slice()
        .sort(
          (a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to),
        )
        .map((rename) => ({ from: rename.from, to: rename.to })),
    }));

  const canonical = {
    integrationBranch: branchNames.integrationBranch,
    children,
  };
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

export interface ExecutePrSplitOptions {
  projectId: string;
  worktreeId: string;
  plan: SplitPlan;
  snapshot: PrDiffSnapshot;
  signal: AbortSignal;
  onProgress: (event: SplitPrProgressEvent) => void;
  getWindow?: () => BrowserWindow | null;
  closePr?: SplitterDeps['closePr'];
}

const ORIGIN_REFRESH_FAILED =
  "Couldn't refresh origin. Try again when origin is reachable.";

const SPLIT_CANCELLED = 'The split was cancelled.';

export async function executePrSplit(
  options: ExecutePrSplitOptions,
): Promise<SplitPrMap> {
  const { projectId, worktreeId, plan, snapshot, signal, onProgress } = options;
  const deps = buildDefaultSplitterDeps(
    projectId,
    worktreeId,
    options.getWindow,
    options.closePr,
  );

  const emit = (
    phase: SplitPrPhase,
    extra: Omit<
      SplitPrProgressEvent,
      'projectId' | 'worktreeId' | 'phase'
    > = {},
  ): void => {
    onProgress({ projectId, worktreeId, phase, ...extra });
  };

  const mapRef: { current: SplitPrMap | null } = { current: null };

  try {
    const repoPath = await deps.resolveOriginalWorktreePath(worktreeId);

    return await runSplit({
      projectId,
      worktreeId,
      repoPath,
      plan,
      snapshot,
      signal,
      deps,
      emit,
      mapRef,
    });
  } catch (error) {
    const map = mapRef.current;
    if (isAbortError(error) && map) {
      map.status = 'cancelled';
      map.updatedAt = new Date().toISOString();
      await deps.writeMap(projectId, worktreeId, map);
      emit('cancelled');
      return map;
    }
    if (isAbortError(error)) {
      emit('cancelled');
      throw new SplitPrExecutionError(SPLIT_CANCELLED, { code: 'cancelled' });
    }

    if (map) {
      map.status = 'failed';
      map.updatedAt = new Date().toISOString();
      await deps.writeMap(projectId, worktreeId, map);
    }
    const typed = toSplitPrError(error);
    emit('error', {
      error: typed.message,
      ...(typed.childIndex !== undefined
        ? { childIndex: typed.childIndex }
        : {}),
    });
    throw typed;
  }
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

function toSplitPrError(error: unknown): SplitPrExecutionError {
  if (error instanceof SplitPrExecutionError) {
    return error;
  }
  if (error instanceof CarveError) {
    return new SplitPrExecutionError(error.message);
  }
  return new SplitPrExecutionError(
    error instanceof Error ? error.message : String(error),
  );
}

function throwIfExecAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    throw new CarveAbortError();
  }
}

interface RunSplitArgs {
  projectId: string;
  worktreeId: string;
  repoPath: string;
  plan: SplitPlan;
  snapshot: PrDiffSnapshot;
  signal: AbortSignal;
  deps: SplitterDeps;
  emit: (
    phase: SplitPrPhase,
    extra?: Omit<SplitPrProgressEvent, 'projectId' | 'worktreeId' | 'phase'>,
  ) => void;
  mapRef: { current: SplitPrMap | null };
}

async function runSplit(args: RunSplitArgs): Promise<SplitPrMap> {
  const {
    projectId,
    worktreeId,
    repoPath,
    plan,
    snapshot,
    signal,
    deps,
    emit,
    mapRef,
  } = args;

  throwIfExecAborted(signal);
  const validation = deps.validatePlan(plan, snapshot);
  if (!validation.valid) {
    const firstError = validation.issues.find((i) => i.severity === 'error');
    throw new SplitPrExecutionError(
      `Split plan is invalid and cannot be executed: ${
        firstError?.message ?? 'validation failed'
      }`,
    );
  }

  const existing = await deps.readMap(projectId, worktreeId);

  const prData = await deps.fetchPrData(repoPath, existing?.originalHeadBranch);
  const detected = detectOriginalPr(prData, existing);
  if (detected.isCrossRepository) {
    throw new SplitPrExecutionError(
      'Split PR does not support fork or cross-repository pull requests',
    );
  }

  await fetchOrigin(repoPath, { prune: true, reportFailure: true }).catch(
    () => {
      throwIfExecAborted(signal);
      throw new SplitPrExecutionError(ORIGIN_REFRESH_FAILED);
    },
  );

  const branchNames = deriveSplitBranchNames(detected.headBranch, plan);
  const childOrder = topologicalChildOrder(plan);
  const planFingerprint = computePlanFingerprint(plan, branchNames);

  const matchingMap =
    existing !== null && existing.originalPrNumber === detected.prNumber
      ? existing
      : null;
  const preflightCheckedOutBranch = await getCheckedOutBranch(repoPath);
  const resumingAfterRetarget =
    matchingMap !== null &&
    preflightCheckedOutBranch === matchingMap.integrationBranch;

  const detectedBase = detected.baseBranch;
  let checkedBaseSha: string | undefined;

  if (!resumingAfterRetarget) {
    const localHead = await resolveRefSha(repoPath, 'HEAD');
    if (localHead !== snapshot.headRef) {
      throw new SplitPrExecutionError(
        'Local checkout no longer matches the PR head; sync/push before splitting',
      );
    }
    if (await hasUncommittedChanges(repoPath)) {
      throw new SplitPrExecutionError(
        'The worktree has uncommitted changes; commit or discard before splitting',
      );
    }

    const baseSha = await resolveExactRefSha(
      repoPath,
      `refs/remotes/origin/${detectedBase}`,
    );
    if (!(await isAncestor(repoPath, baseSha, snapshot.headRef))) {
      throw new SplitPrExecutionError(
        `PR head is not up to date with origin/${detectedBase}; rebase before splitting`,
      );
    }
    if (baseSha !== snapshot.baseRef) {
      throw new SplitPrExecutionError(
        `The base branch "${detectedBase}" changed after this split was planned. Plan the split again.`,
      );
    }
    checkedBaseSha = baseSha;
  }

  let map: SplitPrMap;
  const isResume = matchingMap !== null;
  if (matchingMap !== null) {
    if (matchingMap.originalHeadSha !== snapshot.headRef) {
      throw new SplitPrExecutionError('PR changed since split started');
    }
    if (matchingMap.planFingerprint !== planFingerprint) {
      throw new SplitPrExecutionError(
        'The approved plan differs from the split already in progress — discard the previous split state or resume the original plan',
        { code: 'plan_mismatch' },
      );
    }
    map = matchingMap;
    map.status = 'executing';
  } else {
    const freeNames = await firstFreeSplitBranchNames(
      repoPath,
      detected.headBranch,
      plan,
    );
    const runNames = freeNames ?? branchNames;
    map = initSplitMap({
      detected,
      detectedBase,
      integrationBranch: runNames.integrationBranch,
      worktreeId,
      plan,
      branchNames: runNames,
      headSha: snapshot.headRef,
      planFingerprint,
    });
    const [integrationAvailableLocally, integrationExistsOnOrigin] =
      await settleAll([
        isBranchNameAvailable(repoPath, map.integrationBranch),
        doesRemoteBranchExist(repoPath, map.integrationBranch),
      ]);
    if (!integrationAvailableLocally || integrationExistsOnOrigin) {
      throw new SplitPrExecutionError(
        `Integration branch "${map.integrationBranch}" already exists; refusing to overwrite it`,
      );
    }
  }
  mapRef.current = map;

  const persist = async (): Promise<void> => {
    map.updatedAt = new Date().toISOString();
    const persisted = await deps.writeMap(projectId, worktreeId, map);
    if (!persisted) {
      throw new SplitPrExecutionError(
        'Unable to persist Split PR progress checkpoint',
        { code: 'checkpoint_write_failed' },
      );
    }
  };
  await persist();

  const childByIndex = new Map(map.children.map((c) => [c.index, c]));

  await assertBranchNamesAvailableForNew(repoPath, map);

  throwIfExecAborted(signal);
  emit('creating_integration_branch');
  const originHasIntegration = await doesRemoteBranchExist(
    repoPath,
    map.integrationBranch,
  );
  if (originHasIntegration) {
    if (!isResume) {
      throw new SplitPrExecutionError(
        `Integration branch "${map.integrationBranch}" already exists; refusing to overwrite it`,
      );
    }
  } else {
    const integrationExistsLocally = !(await isBranchNameAvailable(
      repoPath,
      map.integrationBranch,
    ));
    if (integrationExistsLocally && !isResume) {
      throw new SplitPrExecutionError(
        `Integration branch "${map.integrationBranch}" already exists; refusing to overwrite it`,
      );
    }
    if (!integrationExistsLocally) {
      await createBranchWithEmptyCommit(
        repoPath,
        map.integrationBranch,
        checkedBaseSha ?? `refs/remotes/origin/${detectedBase}`,
        INTEGRATION_INIT_MESSAGE,
      );
      try {
        deps.recordGitCommitTelemetry({
          projectId,
          source: 'manual',
          flow: 'split_pr',
          repoCount: 1,
        });
      } catch {}
    }
    await pushNamedBranch(repoPath, map.integrationBranch);
    await persist();
  }

  const childTotal = childOrder.length;
  const setupDoneWorktreeIds = new Set<string>();
  for (const childIndex of childOrder) {
    throwIfExecAborted(signal);
    const child = childByIndex.get(childIndex);
    if (!child) {
      continue;
    }
    await processChild({
      projectId,
      worktreeId,
      repoPath,
      map,
      child,
      childTotal,
      snapshot,
      buildTestCommand: plan.buildTestCommand,
      signal,
      deps,
      emit,
      persist,
      setupDoneWorktreeIds,
    });
  }

  throwIfExecAborted(signal);
  emit('reconstructing_tip');
  await verifyReconstructedTip({
    repoPath,
    map,
    snapshot,
  });

  throwIfExecAborted(signal);
  if (map.integrationPrNumber === undefined) {
    emit('opening_integration_pr');
    const integrationBody = buildIntegrationBody(map);
    const result = await deps.createPr(
      repoPath,
      map.integrationBranch,
      buildIntegrationPrTitle(map),
      integrationBody,
      map.originalBaseBranch,
    );
    if (result.created === true) {
      try {
        deps.recordPullRequestOpenedTelemetry({
          projectId,
          source: 'manual',
          flow: 'split_pr',
          repoCount: 1,
        });
      } catch {}
    }
    map.integrationPrNumber = result.prNumber;
    map.integrationPrUrl = result.prUrl;
    await persist();
  }

  throwIfExecAborted(signal);
  emit('updating_pr_bodies');
  await updateAllPrBodies(repoPath, map, deps);

  throwIfExecAborted(signal);
  emit('retargeting_original');
  const checkedOutBranch = await getCheckedOutBranch(repoPath);
  if (checkedOutBranch !== map.integrationBranch) {
    await checkoutBranch(repoPath, map.integrationBranch);
  }
  await deps.updateOriginalWorktree(projectId, worktreeId, {
    branchName: map.integrationBranch,
    trackedBaseBranch: map.originalBaseBranch,
  });
  await persist();

  throwIfExecAborted(signal);
  const ownedPrNumbers = new Set<number>([
    map.originalPrNumber,
    ...(map.integrationPrNumber !== undefined ? [map.integrationPrNumber] : []),
    ...map.children
      .map((child) => child.prNumber)
      .filter((prNumber): prNumber is number => prNumber !== undefined),
  ]);
  const dependents = (
    await deps.listOpenPrsBasedOnBranch(repoPath, map.originalHeadBranch)
  ).filter((dependent) => !ownedPrNumbers.has(dependent.prNumber));
  if (dependents.length > 0) {
    emit('retargeting_dependents', {
      message: `Retargeting #${dependents
        .map((dependent) => dependent.prNumber)
        .join(', #')} onto ${map.integrationBranch}`,
    });
    for (const dependent of dependents) {
      await deps.updatePrBase(
        repoPath,
        dependent.prNumber,
        map.integrationBranch,
      );
      map.retargetedDependentPrs = [
        ...(map.retargetedDependentPrs ?? []).filter(
          (recorded) => recorded.prNumber !== dependent.prNumber,
        ),
        dependent,
      ];
      await persist();
    }
  }

  throwIfExecAborted(signal);
  emit('closing_original');
  await deps.closePr(
    repoPath,
    map.originalPrNumber,
    `Split into #${map.integrationPrNumber} and its stacked child PRs.`,
  );

  map.status = 'completed';
  await persist();
  emit('done');
  return map;
}

interface DetectedOriginalPr {
  prNumber: number;
  prUrl: string;
  baseBranch: string;
  headBranch: string;
  isCrossRepository: boolean;
  title?: string;
}

function detectOriginalPr(
  prData: RepoPrTrackingData,
  existingMap: SplitPrMap | null,
): DetectedOriginalPr {
  const status = prData.status;
  const snapshot = prData.snapshot;
  const prNumber = status?.prNumber ?? snapshot?.pr.number;
  const prUrl = status?.prUrl ?? snapshot?.pr.htmlUrl;
  const baseBranch = snapshot?.branch.baseRefName;
  const headBranch = prData.branchName;
  const isCrossRepository = snapshot?.pr.isCrossRepository ?? false;
  const title = status?.title ?? snapshot?.pr.title;

  if (
    prNumber === undefined ||
    !prUrl ||
    !baseBranch ||
    baseBranch.length === 0
  ) {
    if (existingMap !== null) {
      return {
        prNumber: existingMap.originalPrNumber,
        prUrl: existingMap.originalPrUrl,
        baseBranch: existingMap.originalBaseBranch,
        headBranch: existingMap.originalHeadBranch,
        isCrossRepository: false,
        title: existingMap.originalPrTitle,
      };
    }
    throw new SplitPrExecutionError(
      'Could not detect an open pull request to split for this branch',
    );
  }

  return { prNumber, prUrl, baseBranch, headBranch, isCrossRepository, title };
}

function initSplitMap(params: {
  detected: DetectedOriginalPr;
  detectedBase: string;
  integrationBranch: string;
  worktreeId: string;
  plan: SplitPlan;
  branchNames: ReturnType<typeof deriveSplitBranchNames>;
  headSha: string;
  planFingerprint: string;
}): SplitPrMap {
  const {
    detected,
    detectedBase,
    integrationBranch,
    worktreeId,
    plan,
    branchNames,
    headSha,
    planFingerprint,
  } = params;
  const now = new Date().toISOString();
  const children: SplitPrChild[] = plan.children
    .slice()
    .sort((a, b) => a.index - b.index)
    .map((child) => ({
      index: child.index,
      title: child.title,
      type: child.type,
      branchName: branchNames.childBranches[child.index],
      baseBranch:
        child.dependsOn.length === 0
          ? integrationBranch
          : branchNames.childBranches[child.dependsOn[0]],
      dependsOn: child.dependsOn,
      changes: child.changes,
      renames: child.renames,
      verifyStatus: 'pending',
    }));

  return {
    version: 1,
    originalPrNumber: detected.prNumber,
    originalPrUrl: detected.prUrl,
    originalBaseBranch: detectedBase,
    originalHeadBranch: detected.headBranch,
    originalHeadSha: headSha,
    ...(detected.title !== undefined && detected.title.length > 0
      ? { originalPrTitle: detected.title }
      : {}),
    integrationBranch,
    originalWorktreeId: worktreeId,
    children,
    buildTestCommand: plan.buildTestCommand,
    planFingerprint,
    status: 'executing',
    createdAt: now,
    updatedAt: now,
  };
}

const SPLIT_BRANCH_PREFIX_ATTEMPTS = 9;

async function firstFreeSplitBranchNames(
  repoPath: string,
  headBranch: string,
  plan: SplitPlan,
): Promise<ReturnType<typeof deriveSplitBranchNames> | undefined> {
  for (let attempt = 1; attempt <= SPLIT_BRANCH_PREFIX_ATTEMPTS; attempt += 1) {
    const names = deriveSplitBranchNames(headBranch, plan, attempt);
    const branches = [
      names.integrationBranch,
      ...Object.values(names.childBranches),
    ];
    const free = await settleAll(
      branches.map(async (branchName) => {
        const [availableLocally, existsOnOrigin, conflictsOnOrigin] =
          await settleAll([
            isBranchNameAvailable(repoPath, branchName),
            doesRemoteBranchExist(repoPath, branchName),
            hasOriginBranchRefConflict(repoPath, branchName),
          ]);
        return availableLocally && !existsOnOrigin && !conflictsOnOrigin;
      }),
    );
    if (free.every(Boolean)) return names;
  }
  return undefined;
}

async function assertBranchNamesAvailableForNew(
  repoPath: string,
  map: SplitPrMap,
): Promise<void> {
  for (const child of map.children) {
    if (child.worktreeId || child.prNumber) {
      continue;
    }
    const [availableLocally, existsOnOrigin] = await settleAll([
      isBranchNameAvailable(repoPath, child.branchName),
      doesRemoteBranchExist(repoPath, child.branchName),
    ]);
    if (!availableLocally || existsOnOrigin) {
      throw new SplitPrExecutionError(
        `Child branch "${child.branchName}" already exists; refusing to overwrite it`,
      );
    }
  }
}

interface ProcessChildArgs {
  projectId: string;
  worktreeId: string;
  repoPath: string;
  map: SplitPrMap;
  child: SplitPrChild;
  childTotal: number;
  snapshot: PrDiffSnapshot;
  buildTestCommand: string;
  signal: AbortSignal;
  deps: SplitterDeps;
  emit: RunSplitArgs['emit'];
  persist: () => Promise<void>;
  setupDoneWorktreeIds: Set<string>;
}

async function ensureWorktreeSetup(params: {
  worktreeId: string;
  childIndex: number;
  childTotal: number;
  signal: AbortSignal;
  deps: SplitterDeps;
  emit: RunSplitArgs['emit'];
  setupDoneWorktreeIds: Set<string>;
}): Promise<void> {
  const { worktreeId, childIndex, childTotal, signal, deps, emit } = params;
  if (params.setupDoneWorktreeIds.has(worktreeId)) {
    return;
  }
  throwIfExecAborted(signal);
  emit('running_setup', { childIndex, childTotal });
  const result = await deps.runWorktreeSetup(worktreeId, signal);
  params.setupDoneWorktreeIds.add(worktreeId);
  if (result.status === 'failed') {
    emit('running_setup', {
      childIndex,
      childTotal,
      message:
        result.detail && result.detail.length > 0
          ? `setup script failed (${result.detail}) — verify may not reflect a working environment`
          : 'setup script failed — verify may not reflect a working environment',
    });
  }
}

async function processChild(argsIn: ProcessChildArgs): Promise<void> {
  const {
    projectId,
    repoPath,
    map,
    child,
    childTotal,
    snapshot,
    buildTestCommand,
    signal,
    deps,
    emit,
    persist,
    setupDoneWorktreeIds,
  } = argsIn;

  if (!child.worktreeId) {
    const created = await deps.createWorktree({
      workspaceId: projectId,
      branchName: child.branchName,
      baseBranch: child.baseBranch,
      startPostCreateSetup: true,
    });
    child.worktreeId = created.id;
    await persist();
    await deps.setWorktreeGrouping(projectId, created.id);
  }

  const childWorktreeId = worktreeIdForSavedReference(
    projectId,
    child.worktreeId,
  );
  const childCwd = await deps.resolveChildWorktreePath(childWorktreeId);

  throwIfExecAborted(signal);
  const carveAlreadyDone =
    child.carveCommitSha !== undefined &&
    (await resolveRefSha(childCwd, 'HEAD').catch(() => null)) ===
      child.carveCommitSha;

  if (!carveAlreadyDone) {
    await ensureWorktreeSetup({
      worktreeId: childWorktreeId,
      childIndex: child.index,
      childTotal,
      signal,
      deps,
      emit,
      setupDoneWorktreeIds,
    });

    emit('carving_child', { childIndex: child.index, childTotal });
    const planChild: SplitPlanChild = {
      index: child.index,
      title: child.title,
      type: child.type,
      dependsOn: child.dependsOn,
      changes: child.changes,
      renames: child.renames ?? [],
      testProof: '',
      risk: 'low',
      rationale: '',
    };

    const childScope = WorkerGitCheckoutScopeSchema.safeParse({
      workspaceId: projectId,
      worktreeId: childWorktreeId,
    });
    const carve = await carveChild({
      repoPath: childCwd,
      childBaseRef: child.baseBranch,
      headSha: snapshot.headRef,
      child: planChild,
      snapshot,
      buildTestCommand,
      commitMessage: `[${child.index}/${childTotal}] ${child.title}`,
      signal,
      deps: { runVerifyCommand: deps.runVerifyCommand },
      ...(childScope.success ? { scope: childScope.data } : {}),
      onCommitted: () => {
        try {
          deps.recordGitCommitTelemetry({
            projectId,
            source: 'manual',
            flow: 'split_pr',
            repoCount: 1,
          });
        } catch {}
      },
      onVerifyStart: () =>
        emit('verifying_child', { childIndex: child.index, childTotal }),
    });

    child.carveCommitSha = carve.commitSha;
    child.verifyStatus = carve.verify.status;
    await persist();

    if (carve.verify.status === RED_VERIFY_STATUS) {
      throw new SplitPrExecutionError(
        `Child ${child.index} ("${child.title}") failed verification; stopping the split`,
        { childIndex: child.index, verifyTail: carve.verify.tail },
      );
    }

    await pushNamedBranch(childCwd, child.branchName);
    await persist();
  } else if (
    child.verifyStatus !== 'green' &&
    child.verifyStatus !== 'skipped'
  ) {
    await ensureWorktreeSetup({
      worktreeId: childWorktreeId,
      childIndex: child.index,
      childTotal,
      signal,
      deps,
      emit,
      setupDoneWorktreeIds,
    });

    const recordedCarveCommitSha = child.carveCommitSha;
    if (recordedCarveCommitSha === undefined) {
      throw new SplitPrExecutionError(
        `Child ${child.index} ("${child.title}") cannot resume verification because its carve commit is missing`,
        { childIndex: child.index },
      );
    }
    await assertCleanAtRef(childCwd, recordedCarveCommitSha, {
      expectedDescription: 'the recorded carve commit',
      operation: 'red-verify resume',
    });

    emit('verifying_child', { childIndex: child.index, childTotal });
    const verify = await runVerify(
      childCwd,
      buildTestCommand,
      signal,
      deps.runVerifyCommand,
    );
    child.verifyStatus = verify.status;
    await persist();

    if (verify.status === RED_VERIFY_STATUS) {
      throw new SplitPrExecutionError(
        `Child ${child.index} ("${child.title}") failed verification; stopping the split`,
        { childIndex: child.index, verifyTail: verify.tail },
      );
    }

    await pushNamedBranch(childCwd, child.branchName);
    await persist();
  } else if (child.prNumber === undefined) {
    await pushNamedBranch(childCwd, child.branchName);
    await persist();
  }

  throwIfExecAborted(signal);
  if (child.prNumber === undefined) {
    emit('opening_child_pr', {
      childIndex: child.index,
      childTotal,
      message: 'Generating PR description…',
    });
    const generated = await deps.generateChildPrContent({
      worktreePath: childCwd,
      branchName: child.branchName,
      baseBranch: child.baseBranch,
    });
    if (generated) {
      child.prTitleGenerated = generated.title;
      child.prBodyBase = generated.body;
      await persist();
    }

    const body = buildChildBody(map, child);
    const result = await deps.createPr(
      repoPath,
      child.branchName,
      buildChildPrTitle(map, child, childTotal),
      body,
      child.baseBranch,
    );
    if (result.created === true) {
      try {
        deps.recordPullRequestOpenedTelemetry({
          projectId,
          source: 'manual',
          flow: 'split_pr',
          repoCount: 1,
        });
      } catch {}
    }
    child.prNumber = result.prNumber;
    child.prUrl = result.prUrl;
    await persist();
  }
}

async function verifyReconstructedTip(params: {
  repoPath: string;
  map: SplitPrMap;
  snapshot: PrDiffSnapshot;
}): Promise<void> {
  const { repoPath, map, snapshot } = params;

  const leafBranches = computeLeafChildBranches(map);
  const tempDir = await mkdtemp(join(tmpdir(), 'canopy-split-tip-'));
  const tempWorktreePath = join(tempDir, 'wt');
  try {
    await addDetachedWorktree(
      repoPath,
      tempWorktreePath,
      map.integrationBranch,
    );
    for (const branch of leafBranches) {
      await mergeBranch(
        tempWorktreePath,
        branch,
        `merge ${branch} for reconstructed-tip check`,
      );
    }

    const [headTree, tipTree] = await settleAll([
      getTreeSha(repoPath, snapshot.headRef),
      getTreeSha(tempWorktreePath, 'HEAD'),
    ]);
    if (headTree !== tipTree) {
      throw new SplitPrExecutionError(
        'Reconstructed tip does not match the original PR head; the split does not reproduce the original diff',
      );
    }
  } finally {
    await removeGitWorktree(repoPath, tempWorktreePath).catch(() => {});
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

function computeLeafChildBranches(map: SplitPrMap): string[] {
  const dependedOn = new Set<number>();
  for (const child of map.children) {
    for (const dep of child.dependsOn) {
      dependedOn.add(dep);
    }
  }
  return map.children
    .filter((child) => !dependedOn.has(child.index))
    .map((child) => child.branchName);
}

const CHILD_BODY_SEPARATOR = '\n\n---\n\n';

function buildIntegrationPrTitle(map: SplitPrMap): string {
  const base =
    map.originalPrTitle && map.originalPrTitle.length > 0
      ? map.originalPrTitle
      : map.originalHeadBranch;
  return `${base} (split)`;
}

function buildChildPrTitle(
  map: SplitPrMap,
  child: SplitPrChild,
  childTotal: number,
): string {
  const base =
    child.prTitleGenerated && child.prTitleGenerated.length > 0
      ? child.prTitleGenerated
      : child.title;
  return `[${child.index}/${childTotal}] ${base}`;
}

function buildChildBody(map: SplitPrMap, child: SplitPrChild): string {
  const stackBlock = buildStackBlock(map, child.index);
  if (child.prBodyBase && child.prBodyBase.length > 0) {
    return `${child.prBodyBase}${CHILD_BODY_SEPARATOR}${stackBlock}`;
  }
  return stackBlock;
}

function buildStackBlock(map: SplitPrMap, currentChildIndex: number): string {
  const total = map.children.length;
  const ordered = map.children.slice().sort((a, b) => a.index - b.index);
  const lines = ordered.map((child) => {
    const prRef = child.prNumber ? `#${child.prNumber}` : child.branchName;
    const parents = child.dependsOn
      .map((dep) => ordered.find((c) => c.index === dep))
      .filter((c): c is SplitPrChild => c !== undefined)
      .map((c) => (c.prNumber ? `#${c.prNumber}` : c.branchName));
    const needs = parents.length > 0 ? `  (needs ${parents.join(', ')})` : '';
    const marker =
      child.index === currentChildIndex ? '        ← this change' : '';
    return `  ${prRef} [${child.index}/${total}] ${child.title}${needs}${marker}`;
  });

  const integrationRef = map.integrationPrNumber
    ? `#${map.integrationPrNumber}`
    : map.integrationBranch;

  const current = ordered.find((c) => c.index === currentChildIndex);
  const parents = (current?.dependsOn ?? [])
    .map((dep) => ordered.find((c) => c.index === dep))
    .filter((c): c is SplitPrChild => c !== undefined)
    .map((c) => (c.prNumber ? `#${c.prNumber}` : c.branchName));
  const trailer: string[] = [
    `Base: ${current?.baseBranch ?? map.integrationBranch}`,
    `Depends on: ${parents.length > 0 ? parents.join(', ') : 'none'}`,
  ];

  return [
    `Part of a Split PR of #${map.originalPrNumber} (integration: ${integrationRef}).`,
    '',
    `Stack (merge into ${map.integrationBranch}, in order):`,
    ...lines,
    '',
    ...trailer,
  ].join('\n');
}

function buildIntegrationBody(map: SplitPrMap): string {
  const childList = map.children
    .slice()
    .sort((a, b) => a.index - b.index)
    .map((child) => {
      const ref = child.prNumber ? `#${child.prNumber}` : child.branchName;
      return `- ${ref} [${child.index}/${map.children.length}] ${child.title}`;
    });
  return [
    `Splits #${map.originalPrNumber} into a stack of smaller PRs.`,
    '',
    'Children:',
    ...childList,
  ].join('\n');
}

function buildIntegrationStackBody(map: SplitPrMap): string {
  const total = map.children.length;
  const ordered = map.children.slice().sort((a, b) => a.index - b.index);
  const lines = ordered.map((child) => {
    const prRef = child.prNumber ? `#${child.prNumber}` : child.branchName;
    const parents = child.dependsOn
      .map((dep) => ordered.find((c) => c.index === dep))
      .filter((c): c is SplitPrChild => c !== undefined)
      .map((c) => (c.prNumber ? `#${c.prNumber}` : c.branchName));
    const needs = parents.length > 0 ? `  (needs ${parents.join(', ')})` : '';
    return `  ${prRef} [${child.index}/${total}] ${child.title}${needs}`;
  });

  return [
    `Splits #${map.originalPrNumber} into a stack of smaller PRs.`,
    '',
    `Stack (merge into ${map.integrationBranch}, in order):`,
    ...lines,
    '',
    `Base: ${map.originalBaseBranch}`,
  ].join('\n');
}

async function updateAllPrBodies(
  repoPath: string,
  map: SplitPrMap,
  deps: SplitterDeps,
): Promise<void> {
  for (const child of map.children) {
    if (child.prNumber === undefined) {
      continue;
    }
    await deps.updatePrBody(
      repoPath,
      child.prNumber,
      buildChildBody(map, child),
    );
  }
  if (map.integrationPrNumber !== undefined) {
    await deps.updatePrBody(
      repoPath,
      map.integrationPrNumber,
      buildIntegrationStackBody(map),
    );
  }
}
