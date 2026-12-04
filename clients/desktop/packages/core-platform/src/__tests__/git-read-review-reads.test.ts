// CAN-8939: the daemon runs the review fingerprint's reads with the argv
// Electron main runs. Only the patch may fetch a partial clone's missing
// objects, with the remote-head read's non-interactive environment; every
// other review read keeps lazy fetch off. Windows doesn't run them.
import {
  gitReviewFingerprintReadArgs,
  type GitReviewFingerprintRead,
} from '@canopy/core-runtime/node/git';
import {
  gitRepositoryCommandFor,
  planGitReadCommand,
  type GitReadCommand,
} from '../git-read/commands';

const git = '/opt/git';
const MiB = 1024 * 1024;
const OID = 'a'.repeat(40);
/** A forwarded environment (CAN-5496), as the request supplies it. */
const ENV = Object.freeze({ PATH: '/usr/bin', HOME: '/home/u', LANG: 'C' });
const NON_INTERACTIVE = {
  ...ENV,
  GIT_TERMINAL_PROMPT: '0',
  GCM_INTERACTIVE: 'never',
};
const NO_LAZY_FETCH = { ...NON_INTERACTIVE, GIT_NO_LAZY_FETCH: '1' };

const thrown = (run: () => unknown): unknown => {
  try {
    run();
  } catch (error) {
    return error;
  }
  return undefined;
};

const READS: readonly GitReviewFingerprintRead[] = [
  { kind: 'review-head' },
  { kind: 'review-ref-exists', ref: 'refs/remotes/origin/main' },
  { kind: 'review-ref-exists', ref: 'refs/heads/feature/x' },
  { kind: 'review-merge-base', ref: 'refs/remotes/origin/develop' },
  { kind: 'review-patch', base: 'HEAD' },
  { kind: 'review-patch', base: OID },
  { kind: 'review-untracked' },
];

describe.each(['darwin', 'linux'] as const)('%s review reads', (os) => {
  const plan = (read: unknown): ReturnType<typeof planGitReadCommand> =>
    planGitReadCommand(os, gitRepositoryCommandFor(os, read)(git), ENV);

  it.each(READS.map((read) => [read.kind, read] as const))(
    '%s runs main argv',
    (_, read) => {
      expect(plan(read)).toMatchObject({
        file: git,
        args: gitReviewFingerprintReadArgs(read),
        maxBuffer: 8 * MiB,
        timeoutMs: undefined,
        input: undefined,
      });
    },
  );

  it('fetches missing objects for the patch only', () => {
    const environments = READS.map((read) => [read.kind, plan(read).env]);
    expect(environments).toEqual([
      ['review-head', NO_LAZY_FETCH],
      ['review-ref-exists', NO_LAZY_FETCH],
      ['review-ref-exists', NO_LAZY_FETCH],
      ['review-merge-base', NO_LAZY_FETCH],
      ['review-patch', NON_INTERACTIVE],
      ['review-patch', NON_INTERACTIVE],
      ['review-untracked', NO_LAZY_FETCH],
    ]);
    for (const [, env] of environments) expect(Object.isFrozen(env)).toBe(true);
  });

  it('kills the patch read with its group', () => {
    expect(READS.map((read) => [read.kind, plan(read).killMode])).toEqual([
      ['review-head', 'graceful'],
      ['review-ref-exists', 'graceful'],
      ['review-ref-exists', 'graceful'],
      ['review-merge-base', 'graceful'],
      ['review-patch', 'force'],
      ['review-patch', 'force'],
      ['review-untracked', 'graceful'],
    ]);
  });

  it.each([
    ['a branch name for a ref', { kind: 'review-ref-exists', ref: 'main' }],
    ['a ref outside origin and heads', { kind: 'review-merge-base', ref: 'refs/tags/v1' }], // prettier-ignore
    ['an option-shaped ref', { kind: 'review-ref-exists', ref: 'refs/heads/-x' }], // prettier-ignore
    ['a range', { kind: 'review-merge-base', ref: 'refs/heads/a..b' }],
    ['a branch base', { kind: 'review-patch', base: 'main' }],
    ['an option base', { kind: 'review-patch', base: '--output=/tmp/x' }],
    ['a short object id', { kind: 'review-patch', base: 'abc1234' }],
    ['a missing ref', { kind: 'review-ref-exists' }],
    ['an unknown review kind', { kind: 'review-log' }],
  ])('refuses %s', (_, read) => {
    expect(thrown(() => gitRepositoryCommandFor(os, read))).toMatchObject({
      code: 'invalid_request',
    });
  });

  it('copies the read, so a later change to it runs nothing new', () => {
    const read = { kind: 'review-patch', base: 'HEAD' };
    const command = gitRepositoryCommandFor(os, read)(git);
    read.base = '--output=/tmp/x';
    expect(planGitReadCommand(os, command, ENV).args).toEqual(
      gitReviewFingerprintReadArgs({ kind: 'review-patch', base: 'HEAD' }),
    );
  });

  it('refuses a planned command whose read was swapped', () => {
    const command = {
      kind: 'git-review-read',
      executable: git,
      read: { kind: 'review-patch', base: '--output=/tmp/x' },
    } as GitReadCommand;
    expect(thrown(() => planGitReadCommand(os, command, ENV))).toMatchObject({
      code: 'invalid_request',
    });
  });
});

describe('Windows', () => {
  it.each(READS.map((read) => [read.kind, read] as const))(
    'does not run %s',
    (_, read) => {
      expect(
        thrown(() => gitRepositoryCommandFor('win32', read)),
      ).toMatchObject({ code: 'unsupported_command' });
      expect(
        thrown(() =>
          planGitReadCommand(
            'win32',
            { kind: 'git-review-read', executable: 'git.exe', read },
            ENV,
          ),
        ),
      ).toMatchObject({ code: 'unsupported_command' });
    },
  );
});
