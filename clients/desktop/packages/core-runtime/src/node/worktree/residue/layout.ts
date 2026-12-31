import {
  dirname,
  posix,
  relative,
  sep,
  win32,
  type PlatformPath,
} from 'node:path';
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
import type { ResiduePlatform } from './contained-fs';

export interface ResidueRoot {
  id: CoreWorktreeResidueRoot;
  path: string;
  extension: string;
  kind: 'directory' | 'file';
}

function platformPath(platform?: ResiduePlatform): PlatformPath {
  if (platform === 'win32') return win32;
  if (platform === 'darwin' || platform === 'linux') return posix;
  return sep === '\\' ? win32 : posix;
}

function projectToPlatform(
  dataRoot: string,
  hostPath: string,
  platform?: ResiduePlatform,
): string {
  if (platform !== 'win32' || sep === '\\') return hostPath;
  const rel = relative(dataRoot, hostPath);
  return win32.join(dataRoot, ...rel.split(sep).filter(Boolean));
}

/**
 * The folder that holds this workspace's worktree checkouts: `checkoutRoot`,
 * the directory its manifest names, inside the workspace directory.
 */
export function residueCheckoutsRoot(
  dataRoot: string,
  workspaceId: string,
  checkoutRoot: string,
  platform?: ResiduePlatform,
): string {
  const pathMod = platformPath(platform);
  const workspaceDir = projectToPlatform(
    dataRoot,
    resolveWorktreeStoreRoots({
      dataRoot,
      workspaceId,
      chatRootKind: 'workspace',
    })['workspace-dir'],
    platform,
  );
  return pathMod.join(workspaceDir, checkoutRoot);
}
export function residueRoots(
  dataRoot: string,
  workspaceId: string,
  checkoutRoot: string,
  platform?: ResiduePlatform,
): ResidueRoot[] {
  const pathMod = platformPath(platform);
  const roots = resolveWorktreeStoreRoots({
    dataRoot,
    workspaceId,
    chatRootKind: 'workspace',
  });
  const chatRoot = projectToPlatform(dataRoot, roots['chat-root'], platform);
  return [
    ...WORKTREE_STORES.map((store) => ({
      id: store.id,
      path: projectToPlatform(
        dataRoot,
        dirname(worktreeStorePath(store, roots, 'placeholder')),
        platform,
      ),
      extension: store.extension,
      kind: store.entryKind,
    })),
    {
      id: 'checkouts',
      path: residueCheckoutsRoot(dataRoot, workspaceId, checkoutRoot, platform),
      extension: '',
      kind: 'directory',
    },
    {
      id: 'archived-containers',
      path: pathMod.join(chatRoot, 'archived-containers'),
      extension: '',
      kind: 'directory',
    },
    {
      id: 'browser-task-slots',
      path: pathMod.join(dataRoot, 'browser-profiles', 'task-slots'),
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
