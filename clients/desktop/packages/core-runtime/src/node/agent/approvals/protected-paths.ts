import { readdir } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { operationLedgerPath } from '../../operations/ledger-path';
import {
  PREFERENCES_BACKUPS_FOLDER,
  PREFERENCES_OWNER_RECORDS_FOLDER,
} from '../../preferences/family';
import { isErrnoException } from '../../type-guards';

export interface ApprovalStorageLocations {
  readonly dataRoot: string;
  readonly approvalsFile: string;
  readonly workspaceDir: string;
}

export type ExistingAncestorResolver = (
  inputPath: string,
  basePath: string,
) => Promise<string | undefined>;

interface ProtectedPathEntry {
  readonly folder: string;
  readonly glob: readonly string[];
}

const PREFERENCES_FILE = 'preferences.json';
const PREFERENCES_BACKUP_GLOB = 'preferences.backup-*.json';
const MIGRATIONS_FILE = 'migrations.json';
const MIGRATIONS_DAMAGED_GLOB = 'migrations.damaged-*.json';

const ownerRecordsFolder = (dataRoot: string): string =>
  join(dataRoot, ...PREFERENCES_OWNER_RECORDS_FOLDER.split('/'));
const backupsFolder = (dataRoot: string): string =>
  join(dataRoot, ...PREFERENCES_BACKUPS_FOLDER.split('/'));

export function approvalProtectedFileWriteOriginals({
  dataRoot,
  approvalsFile,
}: ApprovalStorageLocations): string[] {
  const ownerRecords = ownerRecordsFolder(dataRoot);
  const backups = backupsFolder(dataRoot);
  return [
    approvalsFile,
    join(dataRoot, PREFERENCES_FILE),
    join(dataRoot, 'preferences.last-good.json'),
    join(dataRoot, 'preferences.generation.json'),
    join(dataRoot, 'preference-outbox.json'),
    join(dataRoot, MIGRATIONS_FILE),
    join(dataRoot, 'migrations.last-good.json'),
    dirname(ownerRecords),
    ownerRecords,
    dirname(backups),
    backups,
  ];
}

export function approvalProtectedWriteOnlyOriginals({
  workspaceDir,
}: ApprovalStorageLocations): string[] {
  return [join(workspaceDir, 'CLAUDE.md'), join(workspaceDir, 'AGENTS.md')];
}

export async function approvalProtectedFileWritePaths(
  locations: ApprovalStorageLocations,
  basePath: string,
  resolveExistingAncestorPath: ExistingAncestorResolver,
): Promise<string[]> {
  const { dataRoot } = locations;
  const ownerRecords = ownerRecordsFolder(dataRoot);
  const backups = backupsFolder(dataRoot);
  const chatState = await chatStateProtectedEntries(dataRoot);
  const entries: ProtectedPathEntry[] = [
    { folder: dataRoot, glob: [PREFERENCES_BACKUP_GLOB] },
    { folder: dataRoot, glob: [MIGRATIONS_DAMAGED_GLOB] },
    { folder: ownerRecords, glob: ['*'] },
    { folder: backups, glob: ['*'] },
    { folder: backups, glob: ['*', '*'] },
    { folder: dirname(ownerRecords), glob: ['*'] },
    { folder: dirname(ownerRecords), glob: ['*', '*'] },
    { folder: dirname(backups), glob: ['*'] },
    { folder: dirname(backups), glob: ['*', '*'] },
    ...operationLedgerProtectedEntries(dataRoot),
    ...chatState,
    { folder: dirname(backups), glob: ['*', '*', '*'] },
    { folder: dirname(backups), glob: ['*', '*', '*', '*'] },
    { folder: dirname(backups), glob: ['*', '*', '*', '*', '*'] },
  ];
  return existingPaths([
    ...approvalProtectedFileWriteOriginals(locations).map((path) =>
      protectedNamePath(path, basePath, resolveExistingAncestorPath),
    ),
    ...entries.map(({ folder, glob }) =>
      resolveExistingAncestorPath(folder, basePath).then((resolved) =>
        resolved === undefined ? undefined : join(resolved, ...glob),
      ),
    ),
  ]);
}

export function approvalProtectedWriteOnlyPaths(
  locations: ApprovalStorageLocations,
  basePath: string,
  resolveExistingAncestorPath: ExistingAncestorResolver,
): Promise<string[]> {
  return existingPaths(
    approvalProtectedWriteOnlyOriginals(locations).map((path) =>
      protectedNamePath(path, basePath, resolveExistingAncestorPath),
    ),
  );
}

async function existingPaths(
  paths: readonly Promise<string | undefined>[],
): Promise<string[]> {
  return Array.from(
    new Set(
      (await Promise.all(paths)).filter(
        (path): path is string => path !== undefined,
      ),
    ),
  );
}

function protectedNamePath(
  path: string,
  basePath: string,
  resolveExistingAncestorPath: ExistingAncestorResolver,
): Promise<string | undefined> {
  return resolveExistingAncestorPath(dirname(path), basePath).then((folder) =>
    folder === undefined ? undefined : join(folder, basename(path)),
  );
}

function operationLedgerProtectedEntries(
  dataRoot: string,
): ProtectedPathEntry[] {
  const ledger = operationLedgerPath(dataRoot);
  const folder = dirname(ledger);
  const name = basename(ledger);
  return [
    { folder: dirname(folder), glob: [basename(folder)] },
    ...['', '-wal', '-shm', '-journal'].map((suffix) => ({
      folder,
      glob: [`${name}${suffix}`],
    })),
    { folder, glob: ['.restore-*.sqlite'] },
  ];
}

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

const BACKUP_STORES: readonly Store[] = [['chat-storage', '**']];

const NESTED_STORE_PARENTS = [
  'archived-containers',
  'chat-history',
  'split-recovery',
] as const;

const NESTED_LEGACY_FILES = [
  'chats.json',
  'chats.json.bak',
  'chat-archives.json',
  'chat-archives.json.bak',
  'chat-journal.jsonl',
  'conversation.json',
  'conversation.json.bak',
] as const;

async function chatStateProtectedEntries(
  dataRoot: string,
): Promise<ProtectedPathEntry[]> {
  const workspaces = (
    await Promise.all(
      [join(dataRoot, 'workspaces'), join(dataRoot, 'app-workspaces')].map(
        folderNames,
      ),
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
    ...storeEntries(dataRoot, DATA_STORES),
    ...storeEntries(join(dataRoot, 'backups'), BACKUP_STORES),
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
