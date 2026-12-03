// CAN-4109: the daemon's pull request read host resolves a recorded
// repository from its workspace manifest and the checkout's origin.
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { w5RecordPathFor } from '../../w5/record-port/contract';
import {
  createDaemonPullRequestHost,
  githubRepositoryOfRemote,
} from '../daemon-pull-request-host';
import type { GitHubRequestHandle } from '../request-handle';

const WORKSPACE = '3f2a5c1e-8b7d-4e21-9a0f-6c5d4b3a2e1f';

function dataRootWith(document: Record<string, unknown>): string {
  const dataRoot = mkdtempSync(join(tmpdir(), 'daemon-pr-host-'));
  const file = w5RecordPathFor(join(dataRoot, 'workspaces'), {
    kind: 'manifest',
    workspaceId: WORKSPACE,
  });
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ version: 1, ...document }));
  return dataRoot;
}

const github = {} as GitHubRequestHandle;

describe('daemon pull request host (CAN-4109)', () => {
  it.each([
    ['https://github.com/acme/widgets.git', { owner: 'acme', repo: 'widgets' }],
    [
      'https://token@github.com/acme/widgets',
      { owner: 'acme', repo: 'widgets' },
    ],
    ['git@github.com:acme/widgets.git', { owner: 'acme', repo: 'widgets' }],
    [
      'ssh://git@github.com/acme/widgets.git',
      { owner: 'acme', repo: 'widgets' },
    ],
    ['https://gitlab.com/acme/widgets.git', null],
    ['git@github.com:acme/widgets/extra.git', null],
  ])('reads %s as %j', (url, expected) => {
    expect(githubRepositoryOfRemote(url)).toEqual(expected);
  });

  it("resolves a single-repo workspace's own repository from origin", async () => {
    const reads: string[] = [];
    const host = createDaemonPullRequestHost({
      github,
      dataRoot: dataRootWith({
        type: 'single-repo',
        repoPath: '/repos/widgets',
      }),
      readOriginUrl: (repoPath) => {
        reads.push(repoPath);
        return Promise.resolve('git@github.com:acme/widgets.git');
      },
    });
    await expect(
      host.resolveRepository({ workspaceId: WORKSPACE }, 'read'),
    ).resolves.toEqual({ owner: 'acme', repo: 'widgets' });
    expect(reads).toEqual(['/repos/widgets']);
  });

  it('resolves a multi-repo member by id, and nothing for an unknown id', async () => {
    const host = createDaemonPullRequestHost({
      github,
      dataRoot: dataRootWith({
        type: 'multi-repo',
        sourceRepoPath: '/repos/source',
        repos: [{ id: 'api', repoPath: '/repos/api' }],
      }),
      readOriginUrl: (repoPath) =>
        Promise.resolve(
          repoPath === '/repos/api'
            ? 'https://github.com/acme/api'
            : 'https://github.com/acme/source',
        ),
    });
    await expect(
      host.resolveRepository({ workspaceId: WORKSPACE, repoId: 'api' }, 'read'),
    ).resolves.toEqual({ owner: 'acme', repo: 'api' });
    await expect(
      host.resolveRepository({ workspaceId: WORKSPACE, repoId: 'web' }, 'read'),
    ).resolves.toBeNull();
  });

  it('resolves nothing for write access, a missing manifest or a failed origin read', async () => {
    const dataRoot = dataRootWith({
      type: 'single-repo',
      repoPath: '/repos/widgets',
    });
    const host = createDaemonPullRequestHost({
      github,
      dataRoot,
      readOriginUrl: () => Promise.reject(new Error('no origin')),
    });
    await expect(
      host.resolveRepository({ workspaceId: WORKSPACE }, 'write'),
    ).resolves.toBeNull();
    await expect(
      host.resolveRepository({ workspaceId: WORKSPACE }, 'read'),
    ).resolves.toBeNull();
    await expect(
      host.resolveRepository(
        { workspaceId: '0b9e8d7c-6a5f-4e3d-8c2b-1a0f9e8d7c6b' },
        'read',
      ),
    ).resolves.toBeNull();
  });
});
