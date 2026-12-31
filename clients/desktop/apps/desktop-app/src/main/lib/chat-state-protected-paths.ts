import { readdir } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type { ProtectedPathEntry } from './operation-ledger-protected-paths';
import {
  getAppWorkspacesRootDir,
  getDataDir,
  getWorkspacesRootDir,
} from './paths';
import { isErrnoException } from './type-guards';

/** A store folder and the glob its files sit under. */
type Store = readonly [name: string, glob: '*' | '**'];

const WORKSPACE_STORES: readonly Store[] = [
  ['chat-storage-v2', '**'],
  ['chat-storage-manifests', '*'],
  ['chats', '*'],
  ['chat-archives', '*'],
  ['chat-journals', '*'],
];

const DATA_STORES: readonly Store[] = [
  ['chat-storage-v2', '**'],
  ['chat-storage-manifests', '*'],
  ['plan-explore-chats', '*'],
  ['chat-journals', '*'],
  ['chat-approval-records', '**'],
];

/**
 * The chat store's backups and the folders a restore sets aside beside them
 * (CAN-7167): a restore puts them back as the live chats, so a planted or
 * changed backup would come back as a user's chats.
 */
const BACKUP_STORES: readonly Store[] = [['chat-storage', '**']];

/** Folders whose every child is a store of its own. */
const NESTED_STORE_PARENTS = [
  'archived-containers',
  'chat-history',
  'split-recovery',
] as const;

/**
 * The flat legacy files a nested store's migration reads, and the `.bak`
 * copies it falls back to: an archived container's chats, chat archives and
 * journal, and a history chat's conversation.
 */
const NESTED_LEGACY_FILES = [
  'chats.json',
  'chats.json.bak',
  'chat-archives.json',
  'chat-archives.json.bak',
  'chat-journal.jsonl',
  'conversation.json',
  'conversation.json.bak',
] as const;

/**
 * Every file that holds a chat tab's saved approval mode, session rules and
 * selected repository, and the app's record of them (CAN-8301), as
 * protected-path entries: chat state v2 and its authority manifests, the
 * legacy chats, archives and journals they migrate from, in user and
 * app-managed workspaces and the data root. Inside a workspace, archived
 * containers, standalone chat history and split recovery backups each hold
 * one store per folder, which a restore, a resume or a split undo imports.
 * A chat's next turn trusts what they say, so a governed agent's write to
 * any of them asks under Auto.
 *
 * Each store folder is protected itself, so moving, replacing or linking it
 * asks, and its files are named from the folder, which the approval rule
 * sources resolve through any link. Workspace folders and nested stores are
 * named literally: a wildcard segment would widen a write grant's overlap
 * check to the folder above it. The wildcard nested entries only cover a
 * store created after the list is built.
 */
export async function chatStateProtectedEntries(): Promise<
  ProtectedPathEntry[]
> {
  const workspaces = (
    await Promise.all(
      [getWorkspacesRootDir(), getAppWorkspacesRootDir()].map(folderNames),
    )
  ).flat();
  const nested = await Promise.all(
    workspaces.flatMap((workspace) =>
      NESTED_STORE_PARENTS.map((parent) =>
        nestedStoreEntries(join(workspace, parent)),
      ),
    ),
  );
  return [
    ...workspaces.flatMap((workspace) =>
      storeEntries(workspace, WORKSPACE_STORES),
    ),
    ...nested.flat(),
    ...storeEntries(getDataDir(), DATA_STORES),
    ...storeEntries(join(getDataDir(), 'backups'), BACKUP_STORES),
  ];
}

function storeEntries(
  root: string,
  stores: readonly Store[],
): ProtectedPathEntry[] {
  return stores.flatMap(([name, glob]) => [
    { folder: root, glob: [name] },
    ...linkedFolder(join(root, name)),
    { folder: join(root, name), glob: [glob] },
  ]);
}

/**
 * The folder at its resolved path: an empty glob names the folder the rule
 * sources resolve, so a linked folder is protected at its target too, where
 * a write's resolved path lands.
 */
function linkedFolder(folder: string): ProtectedPathEntry[] {
  return [{ folder, glob: [] }];
}

async function nestedStoreEntries(
  parent: string,
): Promise<ProtectedPathEntry[]> {
  const stores = await folderNames(parent);
  return [
    ...stores.flatMap((store) => [
      { folder: parent, glob: [basename(store)] },
      ...linkedFolder(store),
      ...storeEntries(store, WORKSPACE_STORES),
      ...NESTED_LEGACY_FILES.map((name) => ({ folder: store, glob: [name] })),
    ]),
    ...WORKSPACE_STORES.map(([name, glob]) => ({
      folder: parent,
      glob: ['*', name, glob],
    })),
    ...NESTED_LEGACY_FILES.map((name) => ({
      folder: parent,
      glob: ['*', name],
    })),
  ];
}

async function folderNames(root: string): Promise<string[]> {
  try {
    const entries = await readdir(root, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
      .map((entry) => join(root, entry.name));
  } catch (error) {
    if (
      isErrnoException(error) &&
      (error.code === 'ENOENT' || error.code === 'ENOTDIR')
    )
      return [];
    throw error;
  }
}
