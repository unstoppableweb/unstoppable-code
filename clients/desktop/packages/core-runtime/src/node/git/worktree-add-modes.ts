import { createAndVerifyGitCheckout } from './branch-writes';
import type {
  WorkerGitWorktreeAddMode,
  WorkerGitWorktreeAdded,
} from './worker-git-worktree-writes';
import {
  madeGitWorktreeBranch,
  readGitWorktreeStartCommit,
  type GitWorktreeStartCommitPort,
} from './worktree-writes';

const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

export interface GitWorktreeModeAddPort extends GitWorktreeStartCommitPort {
  fetch(): Promise<void>;
  localBranchExists(branch: string): Promise<boolean>;
  remoteBranchExists(branch: string): Promise<boolean>;
  availableBranchName(branch: string): Promise<string>;
  refTip(ref: string): Promise<string | undefined>;
  readTargetHeadRef(): Promise<string | null>;
  readTrackingConfig(): Promise<string>;
  targetExists(): Promise<boolean>;
  add(
    branch: string,
    startPoint: string | null,
    create: boolean,
    options?: { readonly track?: boolean; readonly noGuessRemote?: boolean },
  ): Promise<void>;
  removeTarget(): Promise<void>;
}

interface MadeBranch {
  readonly name: string;
  readonly commit: string | undefined;
}

async function addFromStartPoint(
  port: GitWorktreeModeAddPort,
  branch: string,
  startPoint: string,
  options: {
    readonly trackingRef?: string;
    readonly exactBranchName?: boolean;
    readonly forceTracking?: boolean;
  },
): Promise<MadeBranch> {
  const name = options.exactBranchName
    ? branch
    : await port.availableBranchName(branch);
  const { trackingRef } = options;
  const add = (): Promise<void> =>
    port.add(name, trackingRef ?? startPoint, true, {
      ...(options.forceTracking && { track: true }),
    });
  if (!trackingRef) {
    const commit = await readGitWorktreeStartCommit(port, startPoint);
    await add();
    return { name, commit };
  }
  const expectedTip = startPoint.replace(/\^\{commit\}$/, '');
  if (!OBJECT_ID.test(expectedTip))
    throw new Error('Worktree tracking requires a pinned commit.');
  await createAndVerifyGitCheckout(
    {
      readHeadRef: () => port.readTargetHeadRef(),
      branchExists: () => port.localBranchExists(name),
      readBranchTip: () => port.refTip(`refs/heads/${name}`),
      readSourceTip: () => port.refTip(trackingRef),
      readTrackingConfig: () => port.readTrackingConfig(),
      worktreeExists: () => port.targetExists(),
    },
    { branch: name, expectedTip, create: add },
  );
  return { name, commit: expectedTip };
}

export async function addGitWorktreeWithMode(
  port: GitWorktreeModeAddPort,
  branch: string,
  mode: WorkerGitWorktreeAddMode,
): Promise<WorkerGitWorktreeAdded> {
  if (mode.kind === 'startPoint') {
    const made = await addFromStartPoint(port, branch, mode.startPoint, {
      ...(mode.trackingRef !== undefined && {
        trackingRef: mode.trackingRef,
      }),
    });
    return madeGitWorktreeBranch(made.name, made.commit);
  }
  const { namespace } = mode;
  await port.fetch();
  if (namespace === 'origin') {
    const ref = `refs/remotes/origin/${branch}`;
    const commit = await port.refTip(ref);
    if (commit === undefined || !OBJECT_ID.test(commit))
      throw new Error(`Branch "${branch}" was not found`);
    if (await port.localBranchExists(branch))
      throw new Error(`Branch "${branch}" exists locally`);
    const made = await addFromStartPoint(port, branch, `${commit}^{commit}`, {
      trackingRef: ref,
      exactBranchName: true,
      forceTracking: true,
    });
    return madeGitWorktreeBranch(made.name, made.commit);
  }
  if (await port.localBranchExists(branch)) {
    await port.add(branch, null, false, {
      ...(namespace === 'local' && { noGuessRemote: true }),
    });
    if (
      namespace === 'local' &&
      (await port.readTargetHeadRef()) !== `refs/heads/${branch}`
    ) {
      await port.removeTarget();
      throw new Error(`Branch "${branch}" could not be checked out`);
    }
    return { branch, created: false };
  }
  if (namespace !== 'local' && (await port.remoteBranchExists(branch))) {
    const startPoint = `refs/remotes/origin/${branch}`;
    const commit = await readGitWorktreeStartCommit(port, startPoint);
    await port.add(branch, startPoint, true, { track: true });
    return madeGitWorktreeBranch(branch, commit);
  }
  throw new Error(`Branch "${branch}" was not found`);
}
