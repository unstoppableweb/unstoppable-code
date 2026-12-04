// CAN-8939: the daemon's review fingerprint reader answers what Electron
// main's does for a refused read and an oversized one, refuses a patch Git
// couldn't produce, leaves host failures to the desktop's in-process
// fallback, and picks the default branch in main's order.
import {
  GitRepositoryReadError,
  type GitRepositoryRead,
  type GitRepositoryReader,
} from '../../git';
import { daemonReviewFingerprintReader } from '../daemon-fingerprint-reader';
import { ReviewFingerprintUnavailableError } from '../fingerprint';

type Answer = string | GitRepositoryReadError;

function readerOver(answers: (read: GitRepositoryRead) => Answer): {
  reads: GitRepositoryRead[];
  git: Pick<GitRepositoryReader, 'read'>;
} {
  const reads: GitRepositoryRead[] = [];
  return {
    reads,
    git: {
      read: (read) => {
        reads.push(read);
        const answer = answers(read);
        return typeof answer === 'string'
          ? Promise.resolve(answer)
          : Promise.reject(answer);
      },
    },
  };
}

const invocation = {
  signal: new AbortController().signal,
  environment: undefined,
};

const PATCH: GitRepositoryRead = { kind: 'review-patch', base: 'HEAD' };
const HEAD: GitRepositoryRead = { kind: 'review-head' };

describe('daemon review fingerprint reader', () => {
  it('answers stdout', async () => {
    const { git } = readerOver(() => 'diff');
    await expect(
      daemonReviewFingerprintReader(git, invocation).run(PATCH, '/r'),
    ).resolves.toBe('diff');
  });

  it.each([
    ['a refused read', HEAD, 'exit_status', null],
    ['an oversized read', HEAD, 'output_limit', null],
    ['an oversized patch, hashed as empty', PATCH, 'output_limit', null],
  ] as const)('answers null for %s', async (_, read, code, expected) => {
    const { git } = readerOver(() => new GitRepositoryReadError(code));
    await expect(
      daemonReviewFingerprintReader(git, invocation).run(read, '/r'),
    ).resolves.toBe(expected);
  });

  it.each(['exit_status', 'timeout', 'deadline_exceeded'] as const)(
    'refuses a patch that ends in %s',
    async (code) => {
      const failure = new GitRepositoryReadError(code, {
        exitCode: code === 'exit_status' ? 128 : undefined,
        lazyFetchBlocked: false,
      });
      const { git } = readerOver(() => failure);
      const refusal = await daemonReviewFingerprintReader(git, invocation)
        .run(PATCH, '/r')
        .catch((error: unknown) => error);
      expect(refusal).toBeInstanceOf(ReviewFingerprintUnavailableError);
      expect(
        (refusal as ReviewFingerprintUnavailableError).underlyingError,
      ).toBe(failure);
    },
  );

  it.each([
    ['git_unavailable', PATCH],
    ['stopped', PATCH],
    ['timeout', HEAD],
    ['git_unavailable', HEAD],
  ] as const)('rejects %s on %j as is', async (code, read) => {
    const failure = new GitRepositoryReadError(code);
    const { git } = readerOver(() => failure);
    await expect(
      daemonReviewFingerprintReader(git, invocation).run(read, '/r'),
    ).rejects.toBe(failure);
  });

  it('rejects with the abort reason once aborted', async () => {
    const controller = new AbortController();
    const reason = new Error('cancelled');
    const { git } = readerOver(() => {
      controller.abort(reason);
      return new GitRepositoryReadError('exit_status');
    });
    await expect(
      daemonReviewFingerprintReader(git, {
        signal: controller.signal,
        environment: undefined,
      }).run(HEAD, '/r'),
    ).rejects.toBe(reason);
  });

  describe('default branch, in desktop-shared getRemoteDefaultBranch order', () => {
    const refused = new GitRepositoryReadError('exit_status');

    it('prefers the local origin/HEAD', async () => {
      const { git, reads } = readerOver((read) =>
        read.kind === 'origin-head' ? 'refs/remotes/origin/trunk\n' : refused,
      );
      await expect(
        daemonReviewFingerprintReader(git, invocation).defaultBranch('/r'),
      ).resolves.toBe('trunk');
      expect(reads.map(({ kind }) => kind)).toEqual(['origin-head']);
    });

    it("then the remote's HEAD", async () => {
      const { git, reads } = readerOver((read) =>
        read.kind === 'remote-head'
          ? 'ref: refs/heads/stable\tHEAD\nabc\tHEAD\n'
          : refused,
      );
      await expect(
        daemonReviewFingerprintReader(git, invocation).defaultBranch('/r'),
      ).resolves.toBe('stable');
      expect(reads.map(({ kind }) => kind)).toEqual([
        'origin-head',
        'remote-head',
      ]);
    });

    it('then origin/main, origin/master, origin/develop', async () => {
      const { git, reads } = readerOver((read) =>
        read.kind === 'origin-branch' && read.branch === 'develop'
          ? 'abc\n'
          : refused,
      );
      await expect(
        daemonReviewFingerprintReader(git, invocation).defaultBranch('/r'),
      ).resolves.toBe('develop');
      expect(reads).toEqual([
        { kind: 'origin-head' },
        { kind: 'remote-head' },
        { kind: 'origin-branch', branch: 'main' },
        { kind: 'origin-branch', branch: 'master' },
        { kind: 'origin-branch', branch: 'develop' },
      ]);
    });

    it('treats an invalid remote name as no answer', async () => {
      const { git } = readerOver((read) =>
        read.kind === 'origin-head' ? 'refs/remotes/origin/-x\n' : refused,
      );
      await expect(
        daemonReviewFingerprintReader(git, invocation).defaultBranch('/r'),
      ).resolves.toBeNull();
    });
  });
});
