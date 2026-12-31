export type WorktreeGitSetupOutcome = 'ready' | 'cancelled' | 'failed';

interface WorktreeGitSetup {
  readonly outcome: Promise<WorktreeGitSetupOutcome>;
  readonly settle: (outcome: WorktreeGitSetupOutcome) => void;
  settled?: WorktreeGitSetupOutcome;
  claimed: boolean;
  tornDown: boolean;
}

const setups = new Map<string, WorktreeGitSetup>();

function setupKey(workspaceId: string, worktreeId: string): string {
  return `${workspaceId}\u0000${worktreeId}`;
}

function forgetIfDone(key: string, setup: WorktreeGitSetup): void {
  if (
    setups.get(key) === setup &&
    setup.settled !== undefined &&
    (setup.settled === 'ready' || setup.claimed || setup.tornDown)
  ) {
    setups.delete(key);
  }
}

export function beginWorktreeGitSetup(
  workspaceId: string,
  worktreeId: string,
): (outcome: WorktreeGitSetupOutcome) => void {
  const key = setupKey(workspaceId, worktreeId);
  let resolve: (outcome: WorktreeGitSetupOutcome) => void = () => undefined;
  const outcome = new Promise<WorktreeGitSetupOutcome>((done) => {
    resolve = done;
  });
  const setup: WorktreeGitSetup = {
    outcome,
    settle: (settled) => {
      if (setup.settled !== undefined) return;
      setup.settled = settled;
      forgetIfDone(key, setup);
      resolve(settled);
    },
    claimed: false,
    tornDown: false,
  };
  setups.set(key, setup);
  return setup.settle;
}

export function settleWorktreeGitSetup(
  workspaceId: string,
  worktreeId: string,
  outcome: WorktreeGitSetupOutcome,
): void {
  const key = setupKey(workspaceId, worktreeId);
  const setup = setups.get(key);
  if (!setup) return;
  if (setup.settled !== undefined) {
    if (outcome === 'ready') setups.delete(key);
    return;
  }
  setup.settle(outcome);
}

export function isWorktreeGitSetupPending(
  workspaceId: string,
  worktreeId: string,
): boolean {
  const setup = setups.get(setupKey(workspaceId, worktreeId));
  return setup !== undefined && setup.settled === undefined;
}

export function waitForWorktreeGitSetup(
  workspaceId: string,
  worktreeId: string,
): Promise<WorktreeGitSetupOutcome> | undefined {
  return setups.get(setupKey(workspaceId, worktreeId))?.outcome;
}

export function claimWorktreeGitSetup(
  workspaceId: string,
  worktreeId: string,
): Promise<WorktreeGitSetupOutcome> | undefined {
  const key = setupKey(workspaceId, worktreeId);
  const setup = setups.get(key);
  if (!setup) return undefined;
  setup.claimed = true;
  forgetIfDone(key, setup);
  return setup.outcome;
}

export function endWorktreeGitSetup(
  workspaceId: string,
  worktreeId: string,
): void {
  const key = setupKey(workspaceId, worktreeId);
  const setup = setups.get(key);
  if (!setup) return;
  setup.tornDown = true;
  setup.settle('cancelled');
  forgetIfDone(key, setup);
}
