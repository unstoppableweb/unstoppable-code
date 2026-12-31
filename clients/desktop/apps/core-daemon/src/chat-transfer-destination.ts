import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import type { GitRepositoryWritePort } from '@canopy/core-runtime/node/git';
import { WORKER_GIT_PATCH_MAX_CHARS } from '@canopy/protocol/canopy-core';
import type { TransferWorkspace } from './chat-transfer-workspace';
import type { HasLiveTerminals } from './terminals';

interface CheckoutState {
  readonly text: string;
  readonly heads: string;
  readonly clean: boolean;
  readonly loose: boolean;
}

const isLoose = (line: string): boolean => !/^[12] [^.]\. /.test(line);

async function readState(
  workspace: TransferWorkspace,
  git: GitRepositoryWritePort,
): Promise<CheckoutState> {
  const { root } = workspace;
  if (!root) throw new Error('The new worktree has no folder.');
  const all: unknown[] = [];
  const heads: string[] = [];
  const changes: string[] = [];
  const checkouts = new Set(workspace.repos.map(({ checkout }) => checkout));
  if (!checkouts.has(root)) {
    all.push(JSON.stringify((await readdir(root)).sort()));
    for (const name of await readdir(root))
      if (name !== 'repos') changes.push(`? ${name}`);
  }
  const members = [...checkouts].filter((path) => path !== root);
  if (members.length)
    for (const name of await readdir(join(root, 'repos')))
      if (!members.includes(join(root, 'repos', name)))
        changes.push(`? repos/${name}`);
  for (const { checkout } of workspace.repos) {
    if (!checkout) throw new Error('A repository has no checkout.');
    const { exitCode, stdout } = await git.run(
      { kind: 'session-state' },
      checkout,
    );
    if (exitCode !== 0) throw new Error('Git could not read the checkout.');
    const lines = stdout.split('\n').filter(Boolean);
    const head = lines.find((line) => line.startsWith('# branch.oid '));
    if (!head) throw new Error('Git named no commit for the checkout.');
    all.push(lines.filter((line) => !/^# branch\.(?:ab|upstream) /.test(line)));
    heads.push(head);
    changes.push(
      ...lines.filter(
        (line) =>
          !line.startsWith('# ') &&
          !(checkout === root && members.length && line === '! repos/'),
      ),
    );
  }
  return {
    text: JSON.stringify([all, changes]),
    heads: heads.join('\n'),
    clean: changes.length === 0,
    loose: changes.some(isLoose),
  };
}

export async function scopeHoldsChats(
  repository: ChatStateV2Repository,
  scope: { projectId: string; worktreeId: string },
): Promise<boolean> {
  if (await repository.scopeStorageMissing(scope)) return false;
  if ((await repository.scopeReadOnlyReason(scope)) === 'unreadable')
    return true;
  const { tabsFile, archivesFile } = await repository.getState(
    scope,
    { chatIds: [] },
    { initializeIfMissing: false },
  );
  return tabsFile.tabs.length > 0 || archivesFile.archived.length > 0;
}

export interface AppliedPatch {
  readonly cwd: string;
  readonly patch: string;
}

export class ImportDestination {
  private workspace: TransferWorkspace | undefined;
  private started: CheckoutState | undefined;
  private left: CheckoutState | undefined;
  private patches: readonly AppliedPatch[] = [];
  private touched = false;

  public constructor(
    private readonly git: GitRepositoryWritePort,
    private readonly repository: ChatStateV2Repository,
    private readonly scope: { projectId: string; worktreeId: string },
    private readonly hasCheckouts: boolean,
    private readonly newBranch: boolean,
    private readonly hasLiveTerminals: HasLiveTerminals,
  ) {}

  public get keptAs(): string {
    if (!this.hasCheckouts)
      return 'The new Work Entry was kept, because it may hold a chat someone started.';
    const { root } = this.workspace ?? {};
    return `The new worktree was kept${root ? ` at ${root}` : ' in this project'}, because it may hold someone's work.`;
  }

  public async start(workspace: TransferWorkspace): Promise<void> {
    this.workspace = workspace;
    if (!this.hasCheckouts) return;
    this.started = await this.read(workspace);
    this.left = this.started;
    if (!this.started?.clean) this.touched = true;
  }

  public async applied(patches: readonly AppliedPatch[]): Promise<void> {
    this.patches = patches;
    if (!this.workspace || !this.hasCheckouts) return;
    this.left = await this.read(this.workspace);
    if (this.left?.loose !== false || this.left.heads !== this.started?.heads)
      this.touched = true;
  }

  public async undoUnlessUsed(): Promise<boolean> {
    try {
      if (await this.isInUse()) return false;
      if (!this.hasCheckouts) return true;
      const { workspace, started, left } = this;
      if (this.touched || !workspace || !started || !left) return false;
      if ((await readState(workspace, this.git)).text !== left.text)
        return false;
      if (this.newBranch && !(await this.isReachable(workspace))) return false;
      if (left.text === started.text) return true;
      return await this.takeBack(
        async () =>
          (await readState(workspace, this.git)).text === started.text &&
          !(await this.isInUse()),
      );
    } catch {
      return false;
    }
  }

  private async takeBack(isUnused: () => Promise<boolean>): Promise<boolean> {
    if (
      this.patches.some(
        ({ patch }) => patch.length > WORKER_GIT_PATCH_MAX_CHARS,
      )
    )
      return false;
    const undone: AppliedPatch[] = [];
    const run = async (
      { cwd, patch }: AppliedPatch,
      mode: 'reverse' | 'index',
    ): Promise<boolean> =>
      (await this.git.run({ kind: 'apply-patch', patch, mode }, cwd))
        .exitCode === 0;
    try {
      let reversed = true;
      for (const applied of [...this.patches].reverse()) {
        reversed = await run(applied, 'reverse');
        if (!reversed) break;
        undone.push(applied);
      }
      if (reversed && (await isUnused())) return true;
    } catch {}
    for (const applied of undone.reverse())
      await run(applied, 'index').catch(() => false);
    return false;
  }

  public async isPresent(): Promise<boolean> {
    const { root } = this.workspace ?? {};
    if (!root) return true;
    try {
      await lstat(root);
      return true;
    } catch (error) {
      return Reflect.get(Object(error), 'code') !== 'ENOENT';
    }
  }

  private async isReachable({ repos }: TransferWorkspace): Promise<boolean> {
    for (const { checkout = '' } of repos) {
      const { exitCode, stdout } = await this.git.run(
        { kind: 'session-refs' },
        checkout,
      );
      if (exitCode !== 0 || stdout.trim().split('\n').length < 2) return false;
    }
    return true;
  }

  private read(
    workspace: TransferWorkspace,
  ): Promise<CheckoutState | undefined> {
    return readState(workspace, this.git).catch(() => undefined);
  }

  private async isInUse(): Promise<boolean> {
    return (
      (this.hasCheckouts && (await this.hasLiveTerminals(this.scope))) ||
      (await scopeHoldsChats(this.repository, this.scope))
    );
  }
}
