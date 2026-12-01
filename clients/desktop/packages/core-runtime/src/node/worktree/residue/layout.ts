import { dirname, join } from 'node:path';
import { isWorktreeUuid } from '@canopy/protocol/uuid';
import type {
  CoreWorktreeResidueEntry,
  CoreWorktreeResidueRoot,
} from '@canopy/protocol/canopy-core';
import {
  WORKTREE_STORES,
  resolveWorktreeStoreRoots,
  worktreeStorePath,
} from '../storage-layout';

export interface ResidueRoot {
  id: CoreWorktreeResidueRoot;
  path: string;
  extension: string;
  kind: 'directory' | 'file';
}
/** The folder that holds this workspace's worktree checkouts. */
export function residueCheckoutsRoot(
  dataRoot: string,
  workspaceId: string,
): string {
  return join(
    resolveWorktreeStoreRoots({
      dataRoot,
      workspaceId,
      chatRootKind: 'workspace',
    })['workspace-dir'],
    'worktrees',
  );
}
export function residueRoots(
  dataRoot: string,
  workspaceId: string,
): ResidueRoot[] {
  const roots = resolveWorktreeStoreRoots({
    dataRoot,
    workspaceId,
    chatRootKind: 'workspace',
  });
  return [
    ...WORKTREE_STORES.map((store) => ({
      id: store.id,
      path: dirname(worktreeStorePath(store, roots, 'placeholder')),
      extension: store.extension,
      kind: store.entryKind,
    })),
    {
      id: 'checkouts',
      path: residueCheckoutsRoot(dataRoot, workspaceId),
      extension: '',
      kind: 'directory',
    },
    {
      id: 'archived-containers',
      path: join(roots['chat-root'], 'archived-containers'),
      extension: '',
      kind: 'directory',
    },
    {
      id: 'browser-task-slots',
      path: join(dataRoot, 'browser-profiles', 'task-slots'),
      extension: '.json',
      kind: 'file',
    },
  ];
}
export type ParsedEntry = Pick<
  CoreWorktreeResidueEntry,
  'key' | 'keyKind' | 'sidecar' | 'note' | 'reason'
> & { match?: string };
const keyPattern = /^[a-z0-9][a-z0-9-]{0,255}$/;
export function parseWorktreeStoreEntry(
  root: Pick<ResidueRoot, 'id' | 'extension'>,
  name: string,
): ParsedEntry {
  const aside =
    root.id === 'checkouts' || root.id === 'archived-containers'
      ? /^\.(.+)\.discard-aside-[a-z-]+$/.exec(name)
      : null;
  const quarantine =
    root.id === 'checkouts' ? /^\.(.+)\.archive-quarantine$/.exec(name) : null;
  const special = aside ?? quarantine;
  if (special) {
    const inner = special[1];
    return keyPattern.test(inner)
      ? {
          key: inner,
          match: inner,
          keyKind: isWorktreeUuid(inner) ? 'uuid' : 'name',
          sidecar: aside ? 'discard-aside' : 'quarantine',
        }
      : { keyKind: 'none', reason: 'not-a-key' };
  }
  if (root.id === 'checkouts' || root.id === 'archived-containers') {
    if (!keyPattern.test(name))
      return keyPattern.test(name.toLowerCase())
        ? { keyKind: 'none', reason: 'case-alias', note: 'case-alias' }
        : { keyKind: 'none', reason: 'not-a-key' };
    return {
      key: name,
      match: name,
      keyKind: root.id === 'checkouts' ? 'checkout-name' : 'container-id',
    };
  }
  let base = name;
  let sidecar: ParsedEntry['sidecar'];
  if (base.startsWith('.')) {
    base = base.slice(1);
    sidecar = 'dot-prefixed';
  }
  const dot = base.indexOf('.');
  const key = dot === -1 ? base : base.slice(0, dot);
  const suffix = base.slice(key.length);
  if (
    root.extension &&
    suffix !== root.extension &&
    !suffix.startsWith(`${root.extension}.`)
  )
    return { keyKind: 'none', reason: 'not-a-key' };
  const tail = root.extension ? suffix.slice(root.extension.length) : suffix;
  if (!sidecar && tail)
    sidecar = tail.startsWith('.staging-')
      ? 'staging'
      : tail === '.bak'
        ? 'backup'
        : 'other';
  if (!keyPattern.test(key))
    return keyPattern.test(key.toLowerCase())
      ? { keyKind: 'none', reason: 'case-alias', note: 'case-alias' }
      : { keyKind: 'none', reason: 'not-a-key' };
  if (root.id === 'browser-task-slots' && !/^[a-f0-9]{64}$/.test(key))
    return { keyKind: 'none', reason: 'not-a-key' };
  return {
    key,
    match: key,
    keyKind:
      root.id === 'browser-task-slots'
        ? 'slot-hash'
        : isWorktreeUuid(key)
          ? 'uuid'
          : 'name',
    ...(sidecar && { sidecar }),
  };
}
