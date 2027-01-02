import { createHash } from 'node:crypto';
import { isAbsolute, join, resolve } from 'node:path';
import { APP_ADVISOR_PROJECT_ID } from '@canopy/protocol/chat-targets';
import { PREFERENCES_ENVELOPE_READ_VERSIONS } from '@canopy/protocol/preferences';
import {
  namespaceBackupRecordPath,
  ownerFlipRecordPath,
  parseOwnerFlipRecord,
  type OwnerFlipRecordRead,
} from '../../storage/owner-records';
import type { StorageWriterPrincipal } from '../../storage/writer-authority';
import { damagedCopyPath } from '../damaged-copies';
import { COWORK_MANAGED_DIR_NAME_PATTERN } from '../filesystem/scope-reader';
import {
  PREFERENCES_BACKUPS_FOLDER,
  PREFERENCES_FAMILY_FILES,
  PREFERENCES_NAMESPACE_ID,
} from '../preferences/family';
import { documentGeneration } from '../preferences/generation';
import {
  CoreWorkspaceRecordsWorkspaceIdSchema,
  w5ManifestImagePath,
} from '../w5/record-image-repositories';
import type {
  ExclusiveMaintenanceTarget,
  ExclusiveMaintenanceTargetRoot,
  HeldTargetRoot,
  OfflineReadPort,
} from './exclusive-window';

export type ItemStoreRowId =
  | 'file_annotations'
  | 'workspace_notes'
  | 'workspace_prompts'
  | 'workspace_claude_md'
  | 'workspace_repo_rules'
  | 'cowork_managed_dir'
  | 'preferences';

export interface ItemStoreSetAsideRule {
  readonly marker: '.damaged-';
  copyPath(path: string, now?: number): string;
}

const SET_ASIDE: ItemStoreSetAsideRule = Object.freeze({
  marker: '.damaged-',
  copyPath: damagedCopyPath,
});

export interface ItemStoreFileDiagnosis {
  readonly path: string;
  readonly size: number;
  readonly sha256: string;
  readonly damaged: boolean;
  readonly newer: boolean;
}

export interface ItemStoreDiagnosis {
  readonly row: ItemStoreRowId;
  readonly root: string;
  readonly status: 'present' | 'absent' | 'unreadable';
  readonly files: readonly ItemStoreFileDiagnosis[];
  readonly unreadable: readonly string[];
  readonly truncated: boolean;
  readonly preferences?: PreferencesStoreDiagnosis;
}

export type PreferencesGenerationState = number | 'absent' | 'unreadable';

export type PreferencesGenerationRelation =
  | 'current'
  | 'behind'
  | 'ahead'
  | 'unknown';

export type PreferencesNamespaceBackupState =
  | { readonly kind: 'absent' }
  | { readonly kind: 'unreadable'; readonly reason: string }
  | {
      readonly kind: 'record';
      readonly backupPath: string;
      readonly digest: string;
      readonly folder: 'present' | 'absent' | 'unreadable';
    };

export type PreferencesMissingRecord = 'namespace-backup' | 'owner-flip-record';

export interface PreferencesStoreDiagnosis {
  readonly versions: Readonly<Record<string, number | null>>;
  readonly generation: {
    readonly record: PreferencesGenerationState;
    readonly primary: PreferencesGenerationState;
    readonly lastGood: PreferencesGenerationState;
    readonly primaryVersusRecord: PreferencesGenerationRelation;
    readonly lastGoodVersusRecord: PreferencesGenerationRelation;
  };
  readonly ownerFlip: OwnerFlipRecordRead;
  readonly namespaceBackup: PreferencesNamespaceBackupState;
  readonly namespaceBackups: readonly string[];
  readonly missing: readonly PreferencesMissingRecord[];
}

export interface ItemStoreMaintenanceTarget extends ExclusiveMaintenanceTarget {
  readonly key: {
    readonly row: ItemStoreRowId;
    readonly subpaths?: readonly string[];
  };
  readonly patterns: readonly string[];
  readonly residualWriters: readonly StorageWriterPrincipal[];
  entries(rootPath: string): readonly string[];
  readonly setAside: ItemStoreSetAsideRule;
  diagnose(
    read: OfflineReadPort,
    root: HeldTargetRoot,
    signal?: AbortSignal,
  ): Promise<ItemStoreDiagnosis>;
}

export interface ItemStoreTargetOptions {
  readonly dataRoot: string;
  readonly coworkDirNames: readonly string[];
}

const WALK_DEPTH = 4;
const WALK_FILES = 20_000;

const FILE_ANNOTATIONS_PATTERNS = [
  '<data>/app-workspaces/{}/worktree-data/{}/file-annotations.json',
  '<data>/workspaces/{}/worktree-data/{}/file-annotations.json',
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPathComponent(name: string): boolean {
  return name !== '' && !name.startsWith('.') && !/[/\\\0]/.test(name);
}

function dataLayout(
  dataRoot: string,
  patterns: readonly string[],
): ReadonlyMap<string, readonly string[]> {
  const layout = new Map<string, string[]>();
  for (const pattern of patterns) {
    const segments = pattern.split('/');
    const wildcard = segments.indexOf('{}');
    if (segments[0] !== '<data>' || wildcard < 2)
      throw new Error(`Unsupported item-store pattern: ${pattern}`);
    const root = join(dataRoot, ...segments.slice(1, wildcard));
    const entries = layout.get(root) ?? [];
    entries.push(segments.slice(wildcard).join('/'));
    layout.set(root, entries);
  }
  return layout;
}

function isStoreName(store: string, name: string): boolean {
  if (name === store || name.startsWith(`${store}${SET_ASIDE.marker}`))
    return true;
  const [prefix, suffix, ...rest] = store.split('{}');
  return (
    suffix !== undefined &&
    rest.length === 0 &&
    name.length > prefix.length + suffix.length &&
    name.startsWith(prefix) &&
    name.endsWith(suffix)
  );
}

function isDamaged(path: string): boolean {
  return path.split('/').some((part) => part.includes(SET_ASIDE.marker));
}

function isNewer(
  path: string,
  bytes: Uint8Array,
  schemaVersion?: number,
): boolean {
  if (schemaVersion === undefined || !path.endsWith('.json')) return false;
  try {
    const value: unknown = JSON.parse(new TextDecoder().decode(bytes));
    return (
      isRecord(value) &&
      typeof value.version === 'number' &&
      value.version > schemaVersion
    );
  } catch {
    return false;
  }
}

interface DiagnosisObserver {
  file(path: string, bytes: Uint8Array): void;
  folder(path: string): void;
}

async function diagnoseRoot(
  read: OfflineReadPort,
  root: HeldTargetRoot,
  row: ItemStoreRowId,
  entries: readonly string[],
  schemaVersion: number | undefined,
  signal: AbortSignal | undefined,
  observe?: DiagnosisObserver,
): Promise<ItemStoreDiagnosis> {
  const files: ItemStoreFileDiagnosis[] = [];
  const unreadable: string[] = [];
  let truncated = false;
  let budget = WALK_FILES;
  const at = (relative: string): string =>
    relative === '' ? root.path : join(root.path, ...relative.split('/'));
  const child = (parent: string, name: string): string =>
    parent === '' ? name : `${parent}/${name}`;
  async function list(
    relative: string,
  ): Promise<readonly string[] | undefined> {
    signal?.throwIfAborted();
    try {
      const names = await read.readDirectory(at(relative));
      return names && [...names].sort();
    } catch {
      unreadable.push(relative);
      return undefined;
    }
  }
  async function collect(relative: string, depth: number): Promise<void> {
    const names = await list(relative);
    if (names) {
      observe?.folder(relative);
      if (depth >= WALK_DEPTH) truncated = true;
      else
        for (const name of names)
          await collect(child(relative, name), depth + 1);
      return;
    }
    if (unreadable.includes(relative)) return;
    if (budget <= 0) {
      truncated = true;
      return;
    }
    budget -= 1;
    try {
      const bytes = await read.readFile(at(relative));
      if (bytes) {
        files.push({
          path: relative,
          size: bytes.byteLength,
          sha256: createHash('sha256').update(bytes).digest('hex'),
          damaged: isDamaged(relative),
          newer:
            !isDamaged(relative) && isNewer(relative, bytes, schemaVersion),
        });
        observe?.file(relative, bytes);
      }
    } catch {
      unreadable.push(relative);
    }
  }
  if (root.state === 'absent')
    return {
      row,
      root: root.declaredPath,
      status: 'absent',
      files,
      unreadable,
      truncated,
    };
  if (!(await list(''))) {
    const status = unreadable.length ? 'unreadable' : 'absent';
    return {
      row,
      root: root.declaredPath,
      status,
      files,
      unreadable,
      truncated,
    };
  }
  for (const entry of entries) {
    const segments = entry.split('/');
    const store = segments[segments.length - 1];
    let parents = [''];
    for (const segment of segments.slice(0, -1)) {
      const next: string[] = [];
      for (const parent of parents)
        if (segment !== '{}') next.push(child(parent, segment));
        else
          for (const name of (await list(parent)) ?? [])
            if (isPathComponent(name)) next.push(child(parent, name));
      parents = next;
    }
    for (const parent of parents)
      for (const name of (await list(parent)) ?? [])
        if (isStoreName(store, name)) {
          budget = WALK_FILES;
          await collect(child(parent, name), 0);
        }
  }
  return {
    row,
    root: root.declaredPath,
    status: 'present',
    files,
    unreadable: [...new Set(unreadable)],
    truncated,
  };
}

function descriptor(options: {
  readonly row: ItemStoreRowId;
  readonly subpaths?: readonly string[];
  readonly patterns: readonly string[];
  readonly principals: readonly StorageWriterPrincipal[];
  readonly residualWriters?: readonly StorageWriterPrincipal[];
  readonly schemaVersion?: number;
  readonly roots: (
    read: OfflineReadPort,
  ) => Promise<readonly ExclusiveMaintenanceTargetRoot[]>;
  readonly entries: (rootPath: string) => readonly string[];
  readonly setAside?: ItemStoreSetAsideRule;
  readonly diagnose?: ItemStoreMaintenanceTarget['diagnose'];
}): ItemStoreMaintenanceTarget {
  const { row, schemaVersion, entries } = options;
  return Object.freeze({
    key: Object.freeze({
      row,
      ...(options.subpaths && {
        subpaths: Object.freeze([...options.subpaths]),
      }),
    }),
    patterns: Object.freeze([...options.patterns]),
    principals: Object.freeze([...options.principals]),
    residualWriters: Object.freeze([...(options.residualWriters ?? [])]),
    roots: options.roots,
    entries,
    setAside: options.setAside ?? SET_ASIDE,
    diagnose:
      options.diagnose ??
      ((read: OfflineReadPort, root: HeldTargetRoot, signal?: AbortSignal) =>
        diagnoseRoot(
          read,
          root,
          row,
          entries(root.declaredPath),
          schemaVersion,
          signal,
        )),
  });
}

const PREFERENCES_PATTERNS = [
  '<data>/preferences.json',
  '<data>/preferences.backup-{}.json',
  '<data>/preferences.generation.json',
  '<data>/preferences.last-good.json',
  '<data>/preferences.json.usage-data-denied.json',
];
const PREFERENCES_ENTRIES = PREFERENCES_PATTERNS.map((pattern) =>
  pattern.slice('<data>/'.length),
);
const PREFERENCES_ROTATING_BACKUP = 'preferences.backup-{}.json';
const OWNER_FLIP_RECORD = ownerFlipRecordPath(PREFERENCES_NAMESPACE_ID);
const NAMESPACE_BACKUP_RECORD = namespaceBackupRecordPath(
  PREFERENCES_NAMESPACE_ID,
);
const ENVELOPE_READ_VERSION = Math.max(...PREFERENCES_ENVELOPE_READ_VERSIONS);
const GENERATION_RECORD_VERSION = 1;
const SHA256 = /^[0-9a-f]{64}$/;

function preferencesSetAside(dataRoot: string): ItemStoreSetAsideRule {
  const live = new Set<string>(
    PREFERENCES_FAMILY_FILES.map((name) => join(dataRoot, name)),
  );
  return Object.freeze({
    marker: SET_ASIDE.marker,
    copyPath: (path: string, now?: number) => {
      if (!live.has(path))
        throw new Error('Only the live preferences files can be set aside.');
      return damagedCopyPath(path, now);
    },
  });
}

function readableVersion(path: string): number | undefined {
  const name = path.slice(path.lastIndexOf('/') + 1);
  if (
    name === 'preferences.json' ||
    name === 'preferences.last-good.json' ||
    isStoreName(PREFERENCES_ROTATING_BACKUP, name)
  )
    return ENVELOPE_READ_VERSION;
  return name === 'preferences.generation.json'
    ? GENERATION_RECORD_VERSION
    : undefined;
}

function relation(
  document: PreferencesGenerationState,
  record: PreferencesGenerationState,
): PreferencesGenerationRelation {
  if (typeof document !== 'number' || typeof record !== 'number')
    return 'unknown';
  return document === record
    ? 'current'
    : document < record
      ? 'behind'
      : 'ahead';
}

async function diagnosePreferences(
  read: OfflineReadPort,
  root: HeldTargetRoot,
  signal: AbortSignal | undefined,
): Promise<ItemStoreDiagnosis> {
  const parsed = new Map<string, unknown>();
  const versions = new Map<string, number | null>();
  const folders = new Set<string>();
  let ownerFlipText: string | undefined;
  const base = await diagnoseRoot(
    read,
    root,
    'preferences',
    [
      ...PREFERENCES_ENTRIES,
      OWNER_FLIP_RECORD,
      NAMESPACE_BACKUP_RECORD,
      PREFERENCES_BACKUPS_FOLDER,
    ],
    undefined,
    signal,
    {
      folder: (path) => folders.add(path),
      file: (path, bytes) => {
        const text = new TextDecoder().decode(bytes);
        if (path === OWNER_FLIP_RECORD) ownerFlipText = text;
        let value: unknown = null;
        try {
          value = JSON.parse(text);
        } catch {}
        parsed.set(path, value);
        versions.set(
          path,
          isRecord(value) && typeof value.version === 'number'
            ? value.version
            : null,
        );
      },
    },
  );
  const unreadable = [...base.unreadable];
  const blocked = (path: string): boolean =>
    folders.has(path) ||
    unreadable.some(
      (entry) => entry === '' || entry === path || path.startsWith(`${entry}/`),
    );
  const state = (path: string): 'present' | 'absent' | 'unreadable' =>
    parsed.has(path) ? 'present' : blocked(path) ? 'unreadable' : 'absent';

  const generationOf = (
    path: string,
    isRecordFile: boolean,
  ): PreferencesGenerationState => {
    const found = state(path);
    if (found !== 'present') return found;
    const value = parsed.get(path);
    if (!isRecord(value)) return 'unreadable';
    if (
      isRecordFile &&
      (value.version !== GENERATION_RECORD_VERSION ||
        value.generation === undefined)
    )
      return 'unreadable';
    return documentGeneration(value) ?? 'unreadable';
  };
  const record = generationOf('preferences.generation.json', true);
  const primary = generationOf('preferences.json', false);
  const lastGood = generationOf('preferences.last-good.json', false);

  const flipState = state(OWNER_FLIP_RECORD);
  const ownerFlip: OwnerFlipRecordRead =
    flipState === 'absent'
      ? { kind: 'absent' }
      : flipState === 'unreadable' || ownerFlipText === undefined
        ? { kind: 'unreadable', reason: 'The owner record could not be read.' }
        : parseOwnerFlipRecord(ownerFlipText, PREFERENCES_NAMESPACE_ID);

  let namespaceBackups: readonly string[] = [];
  let backupsFolder: 'listed' | 'unreadable' =
    base.status === 'unreadable' ? 'unreadable' : 'listed';
  if (base.status === 'present')
    try {
      const names = await read.readDirectory(
        join(root.path, ...PREFERENCES_BACKUPS_FOLDER.split('/')),
      );
      namespaceBackups = [...(names ?? [])]
        .filter((name) => !name.includes('.'))
        .sort();
    } catch {
      backupsFolder = 'unreadable';
      unreadable.push(PREFERENCES_BACKUPS_FOLDER);
    }

  const backupState = state(NAMESPACE_BACKUP_RECORD);
  const backupValue = parsed.get(NAMESPACE_BACKUP_RECORD);
  const backupName =
    isRecord(backupValue) && typeof backupValue.backupPath === 'string'
      ? backupValue.backupPath.slice(PREFERENCES_BACKUPS_FOLDER.length + 1)
      : '';
  let namespaceBackup: PreferencesNamespaceBackupState;
  if (backupState === 'absent') namespaceBackup = { kind: 'absent' };
  else if (
    backupState === 'present' &&
    isRecord(backupValue) &&
    backupValue.namespaceId === PREFERENCES_NAMESPACE_ID &&
    typeof backupValue.backupPath === 'string' &&
    backupValue.backupPath === `${PREFERENCES_BACKUPS_FOLDER}/${backupName}` &&
    isPathComponent(backupName) &&
    isRecord(backupValue.verifiedBy) &&
    typeof backupValue.verifiedBy.digest === 'string' &&
    SHA256.test(backupValue.verifiedBy.digest)
  )
    namespaceBackup = {
      kind: 'record',
      backupPath: backupValue.backupPath,
      digest: backupValue.verifiedBy.digest,
      folder:
        backupsFolder === 'unreadable'
          ? 'unreadable'
          : namespaceBackups.includes(backupName)
            ? 'present'
            : 'absent',
    };
  else
    namespaceBackup = {
      kind: 'unreadable',
      reason:
        backupState === 'unreadable'
          ? 'The backup record could not be read.'
          : 'The backup record does not name a preferences backup.',
    };

  const missing: PreferencesMissingRecord[] = [];
  if (
    namespaceBackup.kind === 'absent' ||
    (namespaceBackup.kind === 'record' && namespaceBackup.folder === 'absent')
  )
    missing.push('namespace-backup');
  if (ownerFlip.kind === 'absent') missing.push('owner-flip-record');

  return {
    ...base,
    files: base.files.map((file) => {
      const limit = readableVersion(file.path);
      const version = versions.get(file.path) ?? null;
      const damaged =
        file.damaged ||
        (!file.path.includes('/') &&
          isStoreName(PREFERENCES_ROTATING_BACKUP, file.path)) ||
        (file.path.startsWith(`${PREFERENCES_BACKUPS_FOLDER}/`) &&
          file.path.split('/')[2].includes('.pre-restore-'));
      return {
        ...file,
        damaged,
        newer:
          !damaged &&
          limit !== undefined &&
          version !== null &&
          version > limit,
      };
    }),
    unreadable: [...new Set(unreadable)],
    preferences: {
      versions: Object.fromEntries(versions),
      generation: {
        record,
        primary,
        lastGood,
        primaryVersusRecord: relation(primary, record),
        lastGoodVersusRecord: relation(lastGood, record),
      },
      ownerFlip,
      namespaceBackup,
      namespaceBackups,
      missing,
    },
  };
}

function dataDescriptor(
  dataRoot: string,
  options: Omit<Parameters<typeof descriptor>[0], 'roots' | 'entries'>,
): ItemStoreMaintenanceTarget {
  const layout = dataLayout(dataRoot, options.patterns);
  const roots = [...layout.keys()].map(
    (path): ExclusiveMaintenanceTargetRoot => ({ path, placement: 'data' }),
  );
  return descriptor({
    ...options,
    roots: () => Promise.resolve(roots),
    entries: (rootPath) => layout.get(rootPath) ?? [],
  });
}

async function coworkRoots(
  dataRoot: string,
  read: OfflineReadPort,
): Promise<readonly ExclusiveMaintenanceTargetRoot[]> {
  const workspaces = join(dataRoot, 'workspaces');
  const roots = new Map<string, ExclusiveMaintenanceTargetRoot>();
  const add = (path: string, placement: 'data' | 'external'): void => {
    if (!roots.has(path)) roots.set(path, { path, placement });
  };
  const ids = [...((await read.readDirectory(workspaces)) ?? [])].sort();
  for (const id of ids) {
    if (!CoreWorkspaceRecordsWorkspaceIdSchema.safeParse(id).success) continue;
    const bytes = await read.readFile(w5ManifestImagePath(workspaces, id));
    if (!bytes) continue;
    const manifest: unknown = JSON.parse(new TextDecoder().decode(bytes));
    if (!isRecord(manifest))
      throw new Error('A workspace manifest is unreadable.');
    if (manifest.type !== 'cowork') continue;
    const folder = manifest.externalPath ?? manifest.folderPath;
    if (folder === undefined || folder === null)
      add(join(workspaces, id, 'home'), 'data');
    else if (
      typeof folder === 'string' &&
      isAbsolute(folder) &&
      !folder.includes('\0')
    )
      add(resolve(folder), 'external');
    else throw new Error('A Cowork folder binding is unreadable.');
  }
  add(join(dataRoot, 'app-workspaces', APP_ADVISOR_PROJECT_ID, 'home'), 'data');
  return [...roots.values()];
}

export function createItemStoreMaintenanceTargets(
  options: ItemStoreTargetOptions,
): readonly ItemStoreMaintenanceTarget[] {
  const { dataRoot, coworkDirNames } = options;
  if (
    !coworkDirNames.length ||
    coworkDirNames.some((name) => !COWORK_MANAGED_DIR_NAME_PATTERN.test(name))
  )
    throw new Error('Cowork folder names must be brand config folder names.');
  const coworkSubpaths = ['notes', 'prompts'] as const;
  const coworkEntries = coworkDirNames.flatMap((dir) =>
    coworkSubpaths.map((subpath) => `${dir}/${subpath}`),
  );
  return Object.freeze([
    dataDescriptor(dataRoot, {
      row: 'file_annotations',
      patterns: FILE_ANNOTATIONS_PATTERNS,
      principals: ['electron_main', 'desktop_cli'],
      schemaVersion: 1,
    }),
    dataDescriptor(dataRoot, {
      row: 'workspace_notes',
      patterns: ['<data>/workspaces/{}/notes'],
      principals: ['daemon'],
      schemaVersion: 1,
    }),
    dataDescriptor(dataRoot, {
      row: 'workspace_prompts',
      patterns: ['<data>/workspaces/{}/prompts'],
      principals: ['daemon'],
      schemaVersion: 1,
    }),
    dataDescriptor(dataRoot, {
      row: 'workspace_claude_md',
      patterns: [
        '<data>/workspaces/{}/CLAUDE.md',
        '<data>/workspaces/{}/AGENTS.md',
      ],
      principals: ['electron_main', 'desktop_cli'],
      residualWriters: ['provider_native'],
    }),
    dataDescriptor(dataRoot, {
      row: 'workspace_repo_rules',
      patterns: ['<data>/workspaces/{}/repo-rules.json'],
      principals: ['electron_main'],
      schemaVersion: 1,
    }),
    descriptor({
      row: 'cowork_managed_dir',
      subpaths: coworkSubpaths,
      patterns: coworkEntries.map((entry) => `{}/${entry}`),
      principals: ['electron_main'],
      residualWriters: ['provider_native'],
      schemaVersion: 1,
      roots: (read) => coworkRoots(dataRoot, read),
      entries: () => coworkEntries,
    }),
    descriptor({
      row: 'preferences',
      patterns: PREFERENCES_PATTERNS,
      principals: ['electron_main', 'daemon'],
      roots: () => Promise.resolve([{ path: dataRoot, placement: 'data' }]),
      entries: () => PREFERENCES_ENTRIES,
      setAside: preferencesSetAside(dataRoot),
      diagnose: diagnosePreferences,
    }),
  ]);
}
