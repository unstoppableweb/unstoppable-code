import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getCurrentBranch,
  getCurrentBranchDisplayName,
  hasBranchBeenPushedToRemote,
  hasRemoteTrackingBranch,
  hasUnpulledCommits,
  hasUnpushedCommits,
} from '@canopy/desktop-shared/lib/git';
import { withGitBranchTrackingReads } from '@canopy/desktop-shared/lib/git-branch-tracking';
import { createSweepCheckoutReads } from '../sweep-checkout-reads';

function run(cwd: string, ...args: string[]): string {
  return execFileSync(
    'git',
    ['-c', 'user.name=a', '-c', 'user.email=a@example.invalid', ...args],
    { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
  ).trim();
}

function commit(cwd: string): void {
  run(cwd, 'commit', '-q', '--allow-empty', '-m', 'change');
}

async function countGitProcesses<T>(
  dir: string,
  read: () => Promise<T>,
): Promise<{ value: T; processes: number }> {
  const traces = mkdtempSync(join(dir, 'traces-'));
  const previous = process.env.GIT_TRACE2_EVENT;
  process.env.GIT_TRACE2_EVENT = traces;
  try {
    const value = await read();
    return { value, processes: readdirSync(traces).length };
  } finally {
    if (previous === undefined) delete process.env.GIT_TRACE2_EVENT;
    else process.env.GIT_TRACE2_EVENT = previous;
  }
}

async function branchFacts(repo: string): Promise<unknown[]> {
  return [
    await getCurrentBranchDisplayName(repo),
    await hasRemoteTrackingBranch(repo),
    await hasUnpushedCommits(repo),
    await hasUnpulledCommits(repo),
    await hasBranchBeenPushedToRemote(repo),
  ];
}

export function registerCheckoutReadsSuite(): void {
  describe('Git facts of many worktrees (CAN-9913)', () => {
    let dir: string;
    let origin: string;
    let repo: string;

    const publish = (branch: string): void => {
      run(repo, 'checkout', '-q', '-b', branch, 'main');
      commit(repo);
      run(repo, 'push', '-q', '-u', 'origin', branch);
    };

    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'checkout-reads-'));
      origin = join(dir, 'origin.git');
      repo = join(dir, 'repo');
      mkdirSync(repo);
      run(dir, 'init', '-q', '--bare', '-b', 'main', origin);
      run(repo, 'init', '-q', '-b', 'main');
      commit(repo);
      run(repo, 'remote', 'add', 'origin', origin);
      run(repo, 'push', '-q', '-u', 'origin', 'main');
    });
    afterEach(() => {
      rmSync(dir, { recursive: true, force: true });
    });

    it('two processes answer five questions about a branch, as separate reads do', async () => {
      const states: Record<string, () => void> = {
        ahead: () => {
          publish('ahead');
          commit(repo);
        },
        behind: () => {
          publish('behind');
          run(repo, 'reset', '-q', '--hard', 'HEAD~1');
        },
        gone: () => {
          publish('gone');
          run(repo, 'update-ref', '-d', 'refs/remotes/origin/gone');
        },
        retargeted: () => {
          publish('retargeted');
          run(repo, 'reset', '-q', '--hard', 'HEAD~1');
          run(repo, 'branch', '-q', '-u', 'origin/main');
        },
        detached: () => {
          run(repo, 'checkout', '-q', '--detach');
        },
      };
      const together: Record<string, unknown> = {};
      const apart: Record<string, unknown> = {};
      const processes: Record<string, number> = {};
      for (const [name, prepare] of Object.entries(states)) {
        prepare();
        apart[name] = await branchFacts(repo);
        const read = await countGitProcesses(dir, () =>
          withGitBranchTrackingReads(() => branchFacts(repo)),
        );
        together[name] = read.value;
        processes[name] = read.processes;
      }
      expect(together).toEqual({
        ahead: ['ahead', true, true, false, true],
        behind: ['behind', true, false, true, true],
        gone: ['gone', false, false, false, false],
        retargeted: ['retargeted', true, false, true, true],
        detached: ['HEAD', false, false, false, false],
      });
      expect(together).toEqual(apart);
      expect(processes).toMatchObject({ ahead: 2, behind: 2, gone: 2 });
    });

    it('a sweep asks a repository for its remote once, and Git again for a detached checkout or one with its own config', async () => {
      const [first, second, detached, configured] = [
        'first',
        'second',
        'detached',
        'configured',
      ].map((name) => {
        const path = join(dir, name);
        run(repo, 'worktree', 'add', '-q', '-b', `branch-${name}`, path);
        return path;
      });
      run(detached, 'checkout', '-q', '--detach');
      run(repo, 'config', 'extensions.worktreeConfig', 'true');
      run(configured, 'config', '--worktree', 'remote.origin.url', 'own');
      const asked: string[] = [];
      const reads = createSweepCheckoutReads<string>({
        currentBranch: (path) => {
          asked.push(`branch ${path}`);
          return getCurrentBranch(path);
        },
        remote: (path) => {
          asked.push(`remote ${path}`);
          return Promise.resolve(
            run(path, 'config', '--get', 'remote.origin.url'),
          );
        },
      });
      const answers: unknown[] = [];
      for (const path of [first, second, detached, configured])
        answers.push([
          await reads.currentBranch(path),
          await reads.remote(path),
        ]);
      expect(answers).toEqual([
        ['branch-first', origin],
        ['branch-second', origin],
        ['HEAD', origin],
        ['branch-configured', 'own'],
      ]);
      expect(asked).toEqual([
        `branch ${first}`,
        `remote ${first}`,
        `branch ${detached}`,
        `branch ${configured}`,
        `remote ${configured}`,
      ]);
    });
  });
}
