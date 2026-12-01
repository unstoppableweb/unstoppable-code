// ---------------------------------------------------------------------------
// Ordered refreshes of a cloud worktree's Changed files lists (REG-3024).
//
// Every refresh reads the uncommitted and committed scopes in parallel and
// publishes one `RemoteControlChangedFiles` for the worktree. Refreshes overlap
// (panel open, turn completion, push), so each worktree keeps a request
// sequence: only the newest refresh started for a worktree may publish, and an
// older answer arriving late is dropped. Nothing is published for a worktree
// that was forgotten, or after the loader is disposed.
//
// Over the web core (CAN-6093) the reads carry no sandbox generation, so a
// pair whose repositories disagree on HEAD is the split that is read again.
// ---------------------------------------------------------------------------

import type { CloudSessionGitChanges } from '@canopy/protocol/cloud-session';
import type { RemoteControlChangedFiles } from '@canopy/protocol/remote-control/shell';
import {
  fetchCloudGitChanges,
  fetchCloudGitChangesOverWebCore,
  toRemoteControlChangedFiles,
  type CloudGitRead,
  type CloudGitWebCoreTarget,
} from './cloud-worktree-git';

export interface CloudWorktreeChangesTarget {
  readonly workspaceLocalId: string;
  readonly worktreeLocalId: string;
  /** The external id of the worktree chat whose session reads the sandbox. */
  readonly chatId: string;
}

export interface CloudWorktreeChangesLoaderDeps {
  readonly fetchChanges: typeof fetchCloudGitChanges;
  readonly publish: (
    worktreeLocalId: string,
    value: RemoteControlChangedFiles,
  ) => void;
  /** The lists last published for the worktree, if any. */
  readonly read: (
    worktreeLocalId: string,
  ) => RemoteControlChangedFiles | undefined;
  /** The worktree on the web core, when its reads go there; null: the routes. */
  readonly webCore?: (
    target: CloudWorktreeChangesTarget,
  ) => CloudGitWebCoreTarget | null;
}

export interface CloudWorktreeChangesLoader {
  refresh(target: CloudWorktreeChangesTarget): Promise<void>;
  /** Whether this worktree's changes were published in this session. */
  loaded(worktreeLocalId: string): boolean;
  /** Drops the worktree: in-flight refreshes for it publish nothing. */
  forget(worktreeLocalId: string): void;
  dispose(): void;
}

type ScopePair = readonly [
  CloudGitRead<CloudSessionGitChanges>,
  CloudGitRead<CloudSessionGitChanges>,
];

function generationOf(
  read: CloudGitRead<CloudSessionGitChanges>,
): string | null {
  return read.kind === 'ok' ? read.value.generation : null;
}

/**
 * Whether the two scopes were provably sampled on different sandbox
 * generations (a stop or restart between them). An unknown generation never
 * counts as a disagreement.
 */
function generationsDisagree([uncommitted, committed]: ScopePair): boolean {
  const left = generationOf(uncommitted);
  const right = generationOf(committed);
  return left !== null && right !== null && left !== right;
}

/** Whether a repository read in both scopes was sampled at two heads. */
function headsDisagree([uncommitted, committed]: ScopePair): boolean {
  if (uncommitted.kind !== 'ok' || committed.kind !== 'ok') return false;
  const heads = new Map<string, string>();
  for (const entry of uncommitted.value.repositories)
    if (entry.state === 'OK')
      heads.set(entry.changes.repoId, entry.changes.headSha);
  return committed.value.repositories.some(
    (entry) =>
      entry.state === 'OK' &&
      (heads.get(entry.changes.repoId) ?? entry.changes.headSha) !==
        entry.changes.headSha,
  );
}

export function createCloudWorktreeChangesLoader(
  deps: CloudWorktreeChangesLoaderDeps,
): CloudWorktreeChangesLoader {
  const sequences = new Map<string, number>();
  const loaded = new Set<string>();
  let nextSequence = 0;
  let disposed = false;

  const readPair = (
    chatId: string,
    core: CloudGitWebCoreTarget | null,
  ): Promise<ScopePair> =>
    core === null
      ? Promise.all([
          deps.fetchChanges(chatId, 'uncommitted'),
          deps.fetchChanges(chatId, 'committed'),
        ])
      : Promise.all([
          fetchCloudGitChangesOverWebCore(core, 'uncommitted'),
          fetchCloudGitChangesOverWebCore(core, 'committed'),
        ]);

  return {
    async refresh(target): Promise<void> {
      if (disposed) return;
      const { worktreeLocalId } = target;
      const sequence = ++nextSequence;
      sequences.set(worktreeLocalId, sequence);
      const current = (): boolean =>
        !disposed && sequences.get(worktreeLocalId) === sequence;
      let value: RemoteControlChangedFiles;
      try {
        const core = deps.webCore?.(target) ?? null;
        const split = core === null ? generationsDisagree : headsDisagree;
        let pair = await readPair(target.chatId, core);
        // One re-read when a stop or restart split the pair; a second split
        // is applied as is and the next trigger corrects it.
        if (current() && split(pair)) {
          pair = await readPair(target.chatId, core);
        }
        if (!current()) return;
        const previous = deps.read(worktreeLocalId);
        value = toRemoteControlChangedFiles({
          workspaceLocalId: target.workspaceLocalId,
          worktreeLocalId,
          uncommitted: pair[0],
          committed: pair[1],
          ...(previous === undefined ? {} : { previous }),
        });
      } catch {
        if (!current()) return;
        const previous = deps.read(worktreeLocalId);
        value = {
          workspaceLocalId: target.workspaceLocalId,
          worktreeLocalId,
          uncommitted: [...(previous?.uncommitted ?? [])],
          committed: [...(previous?.committed ?? [])],
          notices: [{ kind: 'unavailable' }],
        };
      }
      loaded.add(worktreeLocalId);
      deps.publish(worktreeLocalId, value);
    },
    loaded(worktreeLocalId): boolean {
      return loaded.has(worktreeLocalId);
    },
    forget(worktreeLocalId): void {
      sequences.delete(worktreeLocalId);
      loaded.delete(worktreeLocalId);
    },
    dispose(): void {
      disposed = true;
      sequences.clear();
      loaded.clear();
    },
  };
}
