// CAN-8939: on the in-process path (Windows, and a read the route keeps in
// Electron main), core.review.get for a worktree whose changes can't be read
// completely answers a retryable `unavailable` error, never a fingerprint of
// partial changes that could pass a stale review as current.
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  CanopyOperationError,
  createCanopyDispatcher,
} from '@canopy/core-runtime';
import {
  CORE_REVIEW_QUERY_DEFINITIONS,
  REVIEW_GRANTS,
} from '@canopy/protocol/canopy-core';
import { emptyCodeReviewFile } from '@canopy/desktop-shared/types';
import { createCoreReviewAdapter } from '../core-review-adapter';
import { reviewGetFingerprint } from '../review-operations';

jest.mock('../../observability', () => ({
  getObservabilityService: jest.fn(() => ({
    recordAppDiagnostic: jest.fn(),
    recordUsageMetricEvent: jest.fn(),
  })),
}));

const git = (cwd: string, args: string[]): string =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();

const posix = process.platform === 'win32' ? describe.skip : describe;

posix(
  'core.review.get in process for a worktree it cannot read completely',
  () => {
    let root: string;
    const dispatchers: Array<{ shutdown(): Promise<void> }> = [];

    beforeEach(async () => {
      root = await mkdtemp(path.join(os.tmpdir(), 'review-get-unavailable-'));
    });

    afterEach(async () => {
      await Promise.all(dispatchers.splice(0).map((d) => d.shutdown()));
      await rm(root, { recursive: true, force: true });
    });

    /** A blobless clone whose promisor is gone, so the base's blobs can't be fetched. */
    async function cloneWithoutPromisor(): Promise<string> {
      const origin = path.join(root, 'origin');
      git(root, ['init', '-q', '-b', 'main', origin]);
      git(origin, ['config', 'user.email', 'golden@example.com']);
      git(origin, ['config', 'user.name', 'Golden']);
      await writeFile(path.join(origin, 'a.txt'), 'one\n');
      git(origin, ['add', 'a.txt']);
      git(origin, ['commit', '-q', '-m', 'one']);
      git(origin, ['branch', 'base']);
      git(origin, ['switch', '-q', '-c', 'feature']);
      await writeFile(path.join(origin, 'a.txt'), 'feature\n');
      git(origin, ['commit', '-q', '-am', 'feature']);
      git(origin, ['config', 'uploadpack.allowFilter', 'true']);
      const clone = path.join(root, 'clone');
      git(root, [
        'clone',
        '-q',
        '--filter=blob:none',
        '--branch',
        'feature',
        `file://${origin}`,
        clone,
      ]);
      await rm(origin, { recursive: true, force: true });
      return clone;
    }

    test('answers a retryable unavailable error instead of a fingerprint', async () => {
      const clone = await cloneWithoutPromisor();
      const adapter = createCoreReviewAdapter({
        operations: {
          read: () => Promise.resolve({ review: emptyCodeReviewFile() }),
          fingerprint: () =>
            reviewGetFingerprint([
              { repoId: 'default', repoPath: clone, baseBranch: 'base' },
            ]),
          stopped: () => false,
          arm: () => Promise.reject(new Error('not used')),
          upsertComments: () => Promise.reject(new Error('not used')),
          reply: () => Promise.reject(new Error('not used')),
        },
        publish: () => Promise.resolve(),
      });
      const dispatcher = createCanopyDispatcher({
        profile: 'core',
        definitions: {
          queries: CORE_REVIEW_QUERY_DEFINITIONS,
          instructions: {},
          streams: {},
        },
        handlers: {
          queries: { 'core.review.get': adapter.queries['core.review.get'] },
          instructions: {},
          streams: {},
        },
      });
      dispatchers.push(dispatcher);

      const refusal: unknown = await dispatcher
        .query(
          'core.review.get',
          { scope: { projectId: 'project-1', worktreeId: 'worktree-1' } },
          {
            caller: {
              principalId: 'local-desktop-user',
              clientInstanceId: 'renderer',
              authorityId: 'local',
              interfaceKind: 'desktop',
              grants: [REVIEW_GRANTS.read],
            },
            metadata: {},
            signal: new AbortController().signal,
          },
        )
        .then(
          () => undefined,
          (error: unknown) => error,
        );

      if (!(refusal instanceof CanopyOperationError))
        throw new Error('core.review.get answered instead of refusing');
      expect(refusal.payload.kind).toBe('unavailable');
      expect(refusal.payload.retry).toEqual({ kind: 'same_request' });
      expect(refusal.payload.message).toMatch(
        /Couldn't read this worktree's changes completely/,
      );
    });
  },
);
