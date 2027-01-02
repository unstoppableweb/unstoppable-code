import { randomUUID } from 'node:crypto';
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  rmdir,
} from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { z } from 'zod';
import {
  createDirectoryDurably,
  renameWithRetry,
  writeFileAtomically,
} from './atomic-file';
import { CombineRefusedError } from './combine-refusal';
import {
  moveConsumedFolder,
  quoted,
  removeConsumedFolder,
  type ConsumedFolder,
} from './consumed-folder-guard';
import { isMissingFileError } from './fs-utils';
import {
  bestEffortPruneWorktrees,
  isMissingPath,
  relocateWorktree,
} from './git';
import { logMainProcessWarn } from './main-process-logging';
import { getCombineJournalsDir, getDataDir, getWorkspaceDir } from './paths';
import { ROOT_INSTRUCTION_NAMES } from './plain-root-instructions';
import { validateId } from './validation';

const movedCheckoutSchema = z.object({
  repoPath: z.string(),
  oldPath: z.string(),
  newPath: z.string(),
});

const setAsideFolderSchema = z.object({
  path: z.string(),
  aside: z.string(),
  repoPath: z.string().optional(),
  isRoot: z.boolean(),
  workspaceId: z.string(),
  workspaceName: z.string().optional(),
  partlyRemoved: z.boolean().optional(),
});

const combineJournalSchema = z.object({
  version: z.literal(1),
  finished: z.boolean(),
  destination: z.object({
    workspaceId: z.string(),
    worktreeId: z.string(),
    root: z.string(),
  }),
  consumed: z
    .array(
      z.object({
        workspaceId: z.string(),
        worktreeId: z.string(),
        createdAt: z.string(),
      }),
    )
    .min(1),
  moved: z.array(movedCheckoutSchema),
  folders: z.array(setAsideFolderSchema),
});

export type MovedCheckout = z.infer<typeof movedCheckoutSchema>;
export type SetAsideFolder = z.infer<typeof setAsideFolderSchema>;
export type CombineJournal = z.infer<typeof combineJournalSchema>;
export type OwnedFolder = ConsumedFolder & { workspaceId: string };

const openJournals = new Set<string>();

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function journalPath(id: string): string {
  return join(getCombineJournalsDir(), `${id}.json`);
}

function asidePath(id: string, workspaceId: string, index: number): string {
  validateId(workspaceId, 'workspaceId');
  return join(getWorkspaceDir(workspaceId), `.set-aside-${id}-${index}`);
}

async function saveJournal(id: string, journal: CombineJournal): Promise<void> {
  await createDirectoryDurably(getCombineJournalsDir(), {
    dataRoot: getDataDir(),
  });
  await writeFileAtomically(journalPath(id), `${JSON.stringify(journal)}\n`, {
    durable: true,
    mode: 0o600,
  });
}

export async function dropCombineJournal(id: string): Promise<void> {
  await rm(journalPath(id), { force: true }).catch((error: unknown) =>
    logMainProcessWarn("[combine] Couldn't delete a combine record", {
      reason: reasonOf(error),
    }),
  );
}

export class CombineSetAside {
  private readonly id = randomUUID();
  private readonly journal: CombineJournal;
  private saved = false;

  constructor(sides: Pick<CombineJournal, 'destination' | 'consumed'>) {
    this.journal = {
      version: 1,
      finished: false,
      ...sides,
      moved: [],
      folders: [],
    };
    openJournals.add(this.id);
  }

  async recordMove(move: MovedCheckout): Promise<void> {
    this.journal.moved.push(move);
    await this.save();
  }

  async take(folder: OwnedFolder): Promise<SetAsideFolder | undefined> {
    const { path, repoPath, isRoot, workspaceId, workspaceName } = folder;
    if (await isMissingPath(path)) return undefined;
    const { folders } = this.journal;
    const taken: SetAsideFolder = {
      path,
      aside: asidePath(this.id, workspaceId, folders.length),
      repoPath,
      isRoot,
      workspaceId,
      workspaceName,
    };
    folders.push(taken);
    await this.save();
    await moveConsumedFolder(folder, taken.aside);
    return taken;
  }

  async finish(): Promise<void> {
    if (!this.saved) return;
    this.journal.finished = true;
    try {
      await this.save();
      await discardSetAside(this.id, this.journal);
    } catch (error) {
      logMainProcessWarn('[combine] A finished combine left its record', {
        reason: reasonOf(error),
      });
    }
  }

  async undone(): Promise<void> {
    if (this.saved) await dropCombineJournal(this.id);
  }

  close(): void {
    openJournals.delete(this.id);
  }

  private async save(): Promise<void> {
    await saveJournal(this.id, this.journal);
    this.saved = true;
  }
}

export async function readCombineJournals(): Promise<
  { id: string; journal: CombineJournal }[]
> {
  const names = await readdir(getCombineJournalsDir()).catch(
    (error: unknown): string[] => {
      if (isMissingFileError(error)) return [];
      throw error;
    },
  );
  const found: { id: string; journal: CombineJournal }[] = [];
  for (const name of names) {
    const id = basename(name, '.json');
    if (name !== `${id}.json` || name.startsWith('.') || openJournals.has(id))
      continue;
    try {
      const journal = combineJournalSchema.parse(
        JSON.parse(await readFile(journalPath(id), 'utf8')),
      );
      journal.folders.forEach(({ aside, workspaceId }, index) => {
        if (aside !== asidePath(id, workspaceId, index))
          throw new Error(`It names a folder it does not own: "${aside}"`);
      });
      found.push({ id, journal });
    } catch (error) {
      logMainProcessWarn('[combine] Left a combine record alone', {
        id,
        reason: reasonOf(error),
      });
    }
  }
  return found;
}

export async function discardSetAside(
  id: string,
  journal: CombineJournal,
): Promise<void> {
  let kept = false;
  for (const folder of journal.folders) {
    const { aside, repoPath, isRoot, workspaceId, workspaceName } = folder;
    if (await isMissingPath(aside)) continue;
    try {
      if (folder.partlyRemoved) {
        await rm(aside, { recursive: true, force: true });
        if (repoPath) bestEffortPruneWorktrees(repoPath, 'combine cleanup');
      } else
        await removeConsumedFolder({
          action: 'combine',
          path: aside,
          repoPath,
          isRoot,
          workspaceId,
          workspaceName,
          isSetAside: true,
        });
    } catch (error) {
      kept = true;
      if (
        error instanceof CombineRefusedError &&
        error.reason === 'removal-stopped'
      )
        folder.partlyRemoved = true;
      logMainProcessWarn('[combine] A finished combine left a folder', {
        reason: reasonOf(error),
      });
    }
  }
  if (kept) await saveJournal(id, journal);
  else await dropCombineJournal(id);
}

async function moveEntriesBack(
  from: string,
  to: string,
  rollbackErrors: unknown[],
): Promise<string[]> {
  const taken: string[] = [];
  for (const name of await readdir(from)) {
    const source = join(from, name);
    const target = join(to, name);
    try {
      if (await isMissingPath(target)) await rename(source, target);
      else if (
        (await lstat(source)).isDirectory() &&
        (await lstat(target)).isDirectory()
      )
        taken.push(...(await moveEntriesBack(source, target, rollbackErrors)));
      else taken.push(target);
    } catch (error) {
      rollbackErrors.push(
        new Error(`Couldn't put back "${target}": ${reasonOf(error)}`),
      );
    }
  }
  await rmdir(from).catch(() => undefined);
  return taken;
}

async function mergeBack(
  folder: SetAsideFolder,
  rollbackErrors: unknown[],
): Promise<void> {
  const { path, aside, repoPath } = folder;
  if (!(await lstat(path)).isDirectory())
    throw new Error('Something other than a folder is there now.');
  const linkIsBack = repoPath && (await isMissingPath(join(aside, '.git')));
  if (!linkIsBack && !(await isMissingPath(join(path, '.git'))))
    throw new Error('Another checkout is there now.');
  const failures: unknown[] = [];
  let taken: string[] = [];
  const move = async (): Promise<void> => {
    taken = await moveEntriesBack(aside, path, failures);
  };
  if (repoPath) await relocateWorktree(repoPath, aside, path, move);
  else await move();
  rollbackErrors.push(...failures);
  const canopyWroteThem =
    !repoPath &&
    taken.every((file) =>
      ROOT_INSTRUCTION_NAMES.some((name) => file === join(path, name)),
    );
  if (taken.length > 0 && !canopyWroteThem)
    throw new Error(`Newer files are there now: ${quoted(taken)}.`);
  if (failures.length === 0) await rm(aside, { recursive: true, force: true });
}

export async function putBackSetAside(
  folder: SetAsideFolder,
  rollbackErrors: unknown[],
): Promise<void> {
  const { path, aside, repoPath } = folder;
  try {
    if (await isMissingPath(aside)) return;
    if (!(await isMissingPath(path))) {
      await mergeBack(folder, rollbackErrors);
      return;
    }
    await mkdir(dirname(path), { recursive: true });
    if (repoPath) await relocateWorktree(repoPath, aside, path);
    else await renameWithRetry(aside, path);
  } catch (error) {
    rollbackErrors.push(
      new Error(
        `Couldn't put back the folder "${path}", so what is left of it was kept at "${aside}": ${reasonOf(error)}`,
      ),
    );
  }
}
