// CAN-4176 PR 4: one write gateway for github_pr_state. Every write to a PR
// state directory goes through this module, and it refuses any path outside
// one after resolving it.
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type * as StoreModule from '../pr-state-store';

type Store = typeof StoreModule;

async function store(): Promise<Store> {
  return import('../pr-state-store');
}

function root(): {
  data: string;
  stateDir: string;
  isStateDir: (dir: string) => boolean;
} {
  const data = realpathSync(mkdtempSync(join(tmpdir(), 'pr-state-store-')));
  const stateDir = join(
    data,
    'workspaces',
    'w1',
    'worktree-data',
    'wt1',
    'github-pr',
    'repo',
  );
  return { data, stateDir, isStateDir: (dir) => dir === stateDir };
}

async function refused(promise: Promise<unknown>): Promise<void> {
  const { GitHubPrStateWriteRefusedError } = await store();
  await expect(promise).rejects.toBeInstanceOf(GitHubPrStateWriteRefusedError);
}

describe('one write gateway for github_pr_state (CAN-4176 PR 4)', () => {
  it('writes, renames and removes files inside a state directory', async () => {
    const { createGitHubPrStateWriter } = await store();
    const { stateDir, isStateDir } = root();
    const writes: string[] = [];
    const writer = createGitHubPrStateWriter({
      isStateDir,
      onWrite: (write) => writes.push(`${write.op} ${write.path}`),
    });
    await writer.mkdir(stateDir, { recursive: true });
    await writer.writeFile(join(stateDir, 'current.json.staged'), '{}', 'utf8');
    await writer.rename(
      join(stateDir, 'current.json.staged'),
      join(stateDir, 'current.json'),
    );
    expect(readFileSync(join(stateDir, 'current.json'), 'utf8')).toBe('{}');
    await writer.rm(join(stateDir, 'current.json'), { force: true });
    expect(writes).toEqual([
      `mkdir ${stateDir}`,
      `writeFile ${join(stateDir, 'current.json.staged')}`,
      `rename ${join(stateDir, 'current.json')}`,
      `rm ${join(stateDir, 'current.json')}`,
    ]);
  });

  it('refuses an absolute path outside every state directory', async () => {
    const { createGitHubPrStateWriter } = await store();
    const { data, stateDir, isStateDir } = root();
    const writer = createGitHubPrStateWriter({ isStateDir });
    for (const outside of [
      join(data, 'github-refresh-ledger.json'),
      join(`${stateDir}-x`, 'current.json'),
      join(data, 'workspaces', 'w1', 'worktree-data', 'wt1', 'current.json'),
    ]) {
      await refused(writer.writeFile(outside, '{}', 'utf8'));
      await refused(writer.rm(outside, { force: true }));
    }
    await refused(writer.mkdir(data, { recursive: true }));
  });

  it("refuses a path with a '..' segment, even one that resolves inside the state directory", async () => {
    const { createGitHubPrStateWriter } = await store();
    const { stateDir, isStateDir } = root();
    const writer = createGitHubPrStateWriter({ isStateDir });
    await writer.mkdir(stateDir, { recursive: true });
    await refused(
      writer.writeFile(`${stateDir}/../repo/current.json`, '{}', 'utf8'),
    );
    await refused(
      writer.writeFile(`${stateDir}/../other-repo/current.json`, '{}', 'utf8'),
    );
  });

  it('refuses a relative path', async () => {
    const { createGitHubPrStateWriter } = await store();
    const { isStateDir } = root();
    const writer = createGitHubPrStateWriter({ isStateDir });
    await refused(
      writer.writeFile('github-pr/repo/current.json', '{}', 'utf8'),
    );
  });

  it('refuses a write through a symlinked parent, judged by the parent realpath', async () => {
    const { createGitHubPrStateWriter } = await store();
    const { data, stateDir, isStateDir } = root();
    const elsewhere = join(data, 'elsewhere');
    mkdirSync(elsewhere, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    symlinkSync(elsewhere, join(stateDir, 'linked'));
    writeFileSync(join(elsewhere, 'keep.json'), 'kept');
    const writer = createGitHubPrStateWriter({ isStateDir });
    await refused(
      writer.writeFile(join(stateDir, 'linked', 'keep.json'), '{}', 'utf8'),
    );
    expect(readFileSync(join(elsewhere, 'keep.json'), 'utf8')).toBe('kept');
  });

  it('refuses a state directory that is itself a symlink', async () => {
    const { createGitHubPrStateWriter } = await store();
    const { data, stateDir, isStateDir } = root();
    const elsewhere = join(data, 'elsewhere-dir');
    mkdirSync(elsewhere, { recursive: true });
    mkdirSync(join(stateDir, '..'), { recursive: true });
    symlinkSync(elsewhere, stateDir);
    const writer = createGitHubPrStateWriter({ isStateDir });
    await refused(
      writer.writeFile(join(stateDir, 'current.json'), '{}', 'utf8'),
    );
  });

  it('refuses to write onto, rename onto or remove a symlinked file', async () => {
    const { createGitHubPrStateWriter } = await store();
    const { data, stateDir, isStateDir } = root();
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(data, 'victim.json'), 'kept');
    symlinkSync(join(data, 'victim.json'), join(stateDir, 'current.json'));
    writeFileSync(join(stateDir, 'staged.json'), '{}');
    const writer = createGitHubPrStateWriter({ isStateDir });
    await refused(
      writer.writeFile(join(stateDir, 'current.json'), '{}', 'utf8'),
    );
    await refused(
      writer.rename(
        join(stateDir, 'staged.json'),
        join(stateDir, 'current.json'),
      ),
    );
    await refused(writer.rm(join(stateDir, 'current.json'), { force: true }));
    expect(readFileSync(join(data, 'victim.json'), 'utf8')).toBe('kept');
  });

  it('refuses a rename whose source or target leaves the state directory', async () => {
    const { createGitHubPrStateWriter } = await store();
    const { data, stateDir, isStateDir } = root();
    const writer = createGitHubPrStateWriter({ isStateDir });
    await writer.mkdir(stateDir, { recursive: true });
    await writer.writeFile(join(stateDir, 'current.json'), '{}', 'utf8');
    await refused(
      writer.rename(join(stateDir, 'current.json'), join(data, 'stolen.json')),
    );
    await refused(
      writer.rename(join(data, 'planted.json'), join(stateDir, 'current.json')),
    );
  });

  it('names no path content in the refusal message', async () => {
    const { createGitHubPrStateWriter } = await store();
    const { data, isStateDir } = root();
    const writer = createGitHubPrStateWriter({ isStateDir });
    const refusal = await writer
      .writeFile(join(data, 'secret-name.json'), '{}', 'utf8')
      .then(
        () => null,
        (error: unknown) => error,
      );
    expect(refusal).toBeInstanceOf(Error);
    expect((refusal as Error).message).not.toContain('secret-name');
  });
});
