// CAN-8939: Electron main's review fingerprint reads a worktree's changes with
// the argv the daemon runs too. No external diff or textconv program runs, a
// patch over 8 MiB still hashes as an empty diff, a repository with no commits
// yet hashes no patch, and core.review.get refuses a patch Git can't produce
// (here, a partial clone whose promisor is gone) instead of hashing partial
// changes. Arm, refresh and the scheduler keep their fingerprint for it.
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ReviewFingerprintUnavailableError } from '@canopy/core-runtime/node/review';
import { reviewGetFingerprint } from '../canopy-runtime/review-operations';
import { computeReviewFingerprint } from '../lib/code-review-diff';

jest.mock('../observability', () => ({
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

posix('review fingerprint on Electron main', () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'review-fingerprint-'));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  async function repoWithCommit(name: string): Promise<string> {
    const repo = path.join(root, name);
    git(root, ['init', '-q', '-b', 'main', repo]);
    git(repo, ['config', 'user.email', 'golden@example.com']);
    git(repo, ['config', 'user.name', 'Golden']);
    await writeFile(path.join(repo, 'a.txt'), 'one\n');
    git(repo, ['add', 'a.txt']);
    git(repo, ['commit', '-q', '-m', 'one']);
    return repo;
  }

  async function markerScript(name: string, marker: string): Promise<string> {
    const script = path.join(root, name);
    await writeFile(
      script,
      `#!/bin/sh\ntouch '${marker}'\n[ -n "$1" ] && cat "$1"\nexit 0\n`,
    );
    await chmod(script, 0o755);
    return script;
  }

  test('runs no external diff or textconv program the repository configures', async () => {
    const repo = await repoWithCommit('external');
    const externalMarker = path.join(root, 'external-ran');
    const textconvMarker = path.join(root, 'textconv-ran');
    git(repo, [
      'config',
      'diff.external',
      await markerScript('external.sh', externalMarker),
    ]);
    git(repo, [
      'config',
      'diff.mark.textconv',
      await markerScript('textconv.sh', textconvMarker),
    ]);
    await writeFile(path.join(repo, '.gitattributes'), '* diff=mark\n');
    git(repo, ['add', '.gitattributes']);
    git(repo, ['commit', '-q', '-m', 'attributes']);
    await writeFile(path.join(repo, 'a.txt'), 'two\n');

    const fingerprint = await computeReviewFingerprint([
      { repoId: 'default', repoPath: repo, baseBranch: null },
    ]);

    expect(fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(existsSync(externalMarker)).toBe(false);
    expect(existsSync(textconvMarker)).toBe(false);
  });

  test('hashes a patch over 8 MiB as an empty diff, as before', async () => {
    const repo = await repoWithCommit('oversized');
    const fingerprintOf = async (fill: string): Promise<string> => {
      await writeFile(
        path.join(repo, 'a.txt'),
        `${fill.repeat(9 * 1024 * 1024)}\n`,
      );
      return computeReviewFingerprint([
        { repoId: 'default', repoPath: repo, baseBranch: null },
      ]);
    };
    const first = await fingerprintOf('x');
    const second = await fingerprintOf('y');
    await writeFile(path.join(repo, 'a.txt'), 'two\n');
    const small = await computeReviewFingerprint([
      { repoId: 'default', repoPath: repo, baseBranch: null },
    ]);

    expect(first).toBe(second);
    expect(small).not.toBe(first);
  });

  test('fingerprints a repository with no commits yet, as before', async () => {
    const repo = path.join(root, 'unborn');
    git(root, ['init', '-q', '-b', 'main', repo]);
    await writeFile(path.join(repo, 'a.txt'), 'one\n');
    const before = await computeReviewFingerprint([
      { repoId: 'default', repoPath: repo, baseBranch: null },
    ]);
    await writeFile(path.join(repo, 'b.txt'), 'two\n');
    const after = await computeReviewFingerprint([
      { repoId: 'default', repoPath: repo, baseBranch: null },
    ]);

    expect(before).toMatch(/^[0-9a-f]{64}$/);
    expect(after).not.toBe(before);
  });

  test('core.review.get refuses a patch whose missing objects cannot be fetched; arm still fingerprints it', async () => {
    const origin = await repoWithCommit('origin');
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
    const repos = [{ repoId: 'default', repoPath: clone, baseBranch: 'base' }];

    // core.review.get's reads refuse it.
    await expect(reviewGetFingerprint(repos)).rejects.toBeInstanceOf(
      ReviewFingerprintUnavailableError,
    );
    // Arm, refresh, the scheduler and the update publisher still get a
    // fingerprint, as before CAN-8939, so arming the worktree keeps working.
    await expect(computeReviewFingerprint(repos)).resolves.toMatch(
      /^[0-9a-f]{64}$/,
    );
  });
});
