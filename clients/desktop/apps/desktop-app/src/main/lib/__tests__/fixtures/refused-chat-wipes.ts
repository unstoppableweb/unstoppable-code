import type * as NodeFsPromises from 'node:fs/promises';
import { lstat, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import type { DaemonChats, Scope } from '../archive-restore-daemon-chats-suite';

const WIPE_REFUSED = 'These chats cannot be deleted';
export const WIPE_STOPS = ['at the start', 'partway'] as const;
type TransactWith = ChatStateV2Repository['transactWith'];
export function refuseWipes(
  { repository, directoryOf }: Pick<DaemonChats, 'repository' | 'directoryOf'>,
  stop: (typeof WIPE_STOPS)[number],
  refused: () => readonly Scope[],
): () => void {
  if (stop === 'partway') {
    const files = jest.requireActual<typeof NodeFsPromises>('node:fs/promises');
    const remove = files.rm;
    const isRefused = (target: unknown): boolean =>
      refused().some((scope) => target === directoryOf(scope));
    const spy = jest
      .spyOn(files, 'rm')
      .mockImplementation((target, options) =>
        isRefused(target)
          ? Promise.reject(new Error(WIPE_REFUSED))
          : remove(target, options),
      );
    return () => spy.mockRestore();
  }
  const transactWith: TransactWith = repository.transactWith.bind(repository);
  const spy = jest
    .spyOn(repository, 'transactWith')
    .mockImplementation((...args: Parameters<TransactWith>) => {
      const [{ worktreeId }, , { mutationId }] = args;
      return mutationId?.startsWith('scope-delete:') &&
        refused().some((scope) => scope.worktreeId === worktreeId)
        ? Promise.reject(new Error(WIPE_REFUSED))
        : transactWith(...args);
    });
  return () => spy.mockRestore();
}

export function duringWipe(
  { repository }: Pick<DaemonChats, 'repository'>,
  scope: Scope,
  work: () => Promise<void>,
): () => void {
  const transactWith: TransactWith = repository.transactWith.bind(repository);
  let started = false;
  const spy = jest
    .spyOn(repository, 'transactWith')
    .mockImplementation(async (...args: Parameters<TransactWith>) => {
      const [{ worktreeId }, , { mutationId }] = args;
      if (
        !started &&
        mutationId?.startsWith('scope-delete:') &&
        worktreeId === scope.worktreeId
      ) {
        started = true;
        await work();
      }
      return transactWith(...args);
    });
  return () => spy.mockRestore();
}

export const isStored = (folder: string): Promise<boolean> =>
  lstat(folder).then(
    () => true,
    () => false,
  );

export async function saidOnDisk(folder: string): Promise<string[]> {
  const said = new Set<string>();
  for (const entry of await readdir(folder, {
    recursive: true,
    withFileTypes: true,
  })) {
    if (!entry.isFile()) continue;
    const text = await readFile(
      path.join(entry.parentPath, entry.name),
      'latin1',
    );
    for (const [, id] of text.matchAll(/said in ([a-z-]+)/g)) said.add(id);
  }
  return [...said].sort();
}
