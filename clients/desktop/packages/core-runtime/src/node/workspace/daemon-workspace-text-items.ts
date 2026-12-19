import { constants, type BigIntStats } from 'node:fs';
import {
  access,
  lstat,
  mkdir,
  readFile,
  readdir,
  rm,
  stat,
} from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { normalizeCloudAttachmentFilenameStem } from '@canopy/protocol/cloud-attachments';
import { CanopyOperationError } from '../../runtime/errors';
import {
  evaluateDaemonStorageWrite,
  STORAGE_OWNERSHIP,
  StorageWriteRefusedError,
  type StorageHostPlatform,
  type StorageOwnershipRow,
} from '../../storage';
import {
  type ConfirmedFolders,
  ensureFolderChainDurable,
  type FolderChainPorts,
  folderIdentityOf,
} from '../../storage/folder-chain-durability';
import { parseFrontmatterAndBody } from '../catalog/invocable-inventory-helpers';
import { withContainedFile } from '../path-safety';
import { isErrnoException } from '../type-guards';
import { readNodeW5File } from '../w5/file-store';
import { createW5RecordImageReaders } from '../w5/record-image-repositories';
import { worktreeSavedReferencesOfRow } from '../w5/worktree-storage-keys';
import type {
  CoreWorkspaceTextItemDocument,
  CoreWorkspaceTextItemEntry,
  CoreWorkspaceTextItemKind,
  CoreWorkspaceTextItemOrigin,
  CoreWorkspaceTextItemsHost,
} from './workspace-note-items';
import {
  type CoreWorkspaceItemAdmittedScope,
  WorkspaceItemAppliedError,
} from './workspace-items';
import { workspaceTextItemsFolder } from './workspace-text-item-paths';

/*
 * CAN-9912: the daemon's notes and prompts store for code workspaces, the one
 * writer of `workspace_notes` and `workspace_prompts`. Moved from Electron
 * main's lib/workspace-items.ts with its format unchanged:
 *
 *   <dataRoot>/workspaces/<workspaceId>/notes/<name>.md   + notes/index.json
 *   <dataRoot>/workspaces/<workspaceId>/prompts/<name>.md + prompts/index.json
 *
 * The index (version 1) keeps each item's title, times and origin worktree
 * (a stable ID plus a branch name snapshot). A list reconciles the folder
 * with the index: a hand-dropped `.md` file is adopted without an origin, an
 * entry whose file is gone is dropped, and a stale branch snapshot is
 * refreshed from the live worktree, all written back only while this daemon
 * may write the store.
 *
 * It serves only a code workspace the W5 index lists. A Cowork workspace's
 * items live in its own folder and a Bot's in its home; both stay with
 * Electron main (CAN-4735), so every such scope answers `kindUnavailable`
 * here, as does an app-managed or unlisted ID. A write needs the store's
 * ownership row to admit the daemon and the host's file ports.
 */

const INDEX_FILENAME = 'index.json';

/** The storage ownership row of each kind's store. */
const STORE = {
  note: 'workspace_notes',
  prompt: 'workspace_prompts',
} as const satisfies Record<CoreWorkspaceTextItemKind, string>;

/** The file effects the daemon composes from core-platform. */
export interface DaemonWorkspaceTextItemFilePorts {
  /**
   * Installs `data` at `target` as Electron main did: a complete, synced
   * sibling renamed over it, then its folder flushed; a replaced file keeps
   * its mode and owner (core-platform's `installItemFile`).
   */
  readonly installItemFile: (
    target: string,
    data: string,
    beforeRename: () => Promise<void>,
  ) => Promise<void>;
  /** Flushes a folder so its entries persist (core-platform's `flushDirectory`). */
  readonly flushDirectory: (folder: string) => Promise<void>;
}

export interface DaemonWorkspaceTextItemsHostOptions {
  /** The canonical data root the daemon serves. */
  readonly dataRoot: string;
  /** Without them every write is refused as `capability_unavailable`. */
  readonly files?: DaemonWorkspaceTextItemFilePorts;
  /** The ownership rows writes are admitted against; the compiled ones by default. */
  readonly ownership?: readonly StorageOwnershipRow[];
  /** The daemon's OS, for a row still legacy on some platforms. */
  readonly platform?: StorageHostPlatform;
}

interface IndexEntry {
  id: string;
  filename: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  originWorktreeId?: string;
  originBranchName?: string;
}

interface LiveWorktree {
  readonly uuid: string;
  readonly branchName: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errnoCode(error: unknown): string | undefined {
  return isErrnoException(error) ? error.code : undefined;
}

function isMissing(error: unknown): boolean {
  const code = errnoCode(error);
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function itemUnavailable(
  kind: CoreWorkspaceTextItemKind,
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    code: 'core.workspace.item.kindUnavailable',
    message: `Workspace items of kind ${kind} are not available.`,
    retry: { kind: 'never' },
  });
}

function storeUnavailable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message: 'The workspace list cannot be read right now. Try again.',
    retry: { kind: 'same_request' },
  });
}

// Markdown already changed. Replaying a create could allocate a second name.
function indexUpdateFailed(error: unknown): never {
  throw new WorkspaceItemAppliedError(
    {
      kind: 'internal',
      message:
        'The workspace item changed, but its index could not be updated.',
      retry: { kind: 'never' },
    },
    error,
  );
}

function parseIndexEntry(value: unknown): IndexEntry | null {
  if (!isRecord(value)) return null;
  const { id, filename, title, createdAt, updatedAt } = value;
  if (
    typeof id !== 'string' ||
    typeof filename !== 'string' ||
    typeof title !== 'string' ||
    typeof createdAt !== 'string' ||
    typeof updatedAt !== 'string'
  )
    return null;
  const entry: IndexEntry = { id, filename, title, createdAt, updatedAt };
  if (typeof value.originWorktreeId === 'string' && value.originWorktreeId)
    entry.originWorktreeId = value.originWorktreeId;
  if (typeof value.originBranchName === 'string' && value.originBranchName)
    entry.originBranchName = value.originBranchName;
  return entry;
}

/** The index's own entry: an ID such as `constructor` never resolves to an inherited key. */
function indexEntry(
  index: Record<string, IndexEntry>,
  id: string,
): IndexEntry | undefined {
  return Object.prototype.hasOwnProperty.call(index, id)
    ? index[id]
    : undefined;
}

async function readIndex(
  dataRoot: string,
  dir: string,
): Promise<{
  items: Record<string, IndexEntry>;
  beforeRename: () => Promise<void>;
}> {
  const path = join(dir, INDEX_FILENAME);
  let version: string | null = null;
  // Match the opened index, including absence, before every rename attempt.
  const beforeRename = async (): Promise<void> => {
    if ((await fileVersion(path)) !== version) throw storeUnavailable();
  };
  let parsed: unknown;
  try {
    // Only absence starts a new index. A refused link or failed read must
    // stop reconciliation and edits before either file is replaced.
    parsed = await withContainedFile(dataRoot, path, async (handle) => {
      version = versionOf(await handle.stat({ bigint: true }));
      const value: unknown = JSON.parse(await handle.readFile('utf8'));
      return value;
    });
  } catch (error) {
    if (version === null && errnoCode(error) === 'ENOENT')
      return { items: {}, beforeRename };
    throw storeUnavailable();
  }
  if (!isRecord(parsed) || !isRecord(parsed.items)) throw storeUnavailable();
  const items: Record<string, IndexEntry> = {};
  for (const value of Object.values(parsed.items)) {
    const entry = parseIndexEntry(value);
    if (entry !== null) items[entry.id] = entry;
  }
  return { items, beforeRename };
}

function titleFromContent(
  kind: CoreWorkspaceTextItemKind,
  id: string,
  raw: string,
): string {
  if (kind === 'prompt') {
    const { frontmatter } = parseFrontmatterAndBody(raw);
    if (typeof frontmatter.title === 'string' && frontmatter.title.trim())
      return frontmatter.title.trim();
    return id.replace(/-/g, ' ');
  }
  const heading = raw.match(/^#\s+(.+)$/m)?.[1]?.trim();
  return heading || id.replace(/-/g, ' ');
}

function resolveOrigin(
  entry: IndexEntry,
  worktrees: ReadonlyMap<string, LiveWorktree>,
): { origin: CoreWorkspaceTextItemOrigin; liveBranchName?: string } {
  if (entry.originWorktreeId === undefined) return { origin: {} };
  const live = worktrees.get(entry.originWorktreeId);
  if (live !== undefined)
    return {
      origin: {
        worktreeId: live.uuid,
        branchName: live.branchName,
        worktreeExists: true,
      },
      liveBranchName: live.branchName,
    };
  // The origin worktree is gone; without a snapshot its branch is unknown.
  if (entry.originBranchName === undefined) return { origin: {} };
  return {
    origin: {
      worktreeId: entry.originWorktreeId,
      branchName: entry.originBranchName,
      worktreeExists: false,
    },
  };
}

function versionOf(info: BigIntStats): string {
  return `${info.dev}:${info.ino}:${info.mode}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
}

/** Changes with any write to or replacement of the file; null only when absent. */
async function fileVersion(path: string): Promise<string | null> {
  try {
    return versionOf(await lstat(path, { bigint: true }));
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

/** Reads a regular file's bytes and times; a link or folder is not an item. */
async function readItemFile(
  path: string,
): Promise<{ raw: Buffer; birthtime: Date; mtime: Date }> {
  const info = await lstat(path);
  if (!info.isFile())
    throw Object.assign(new Error(`ENOENT: not an item file, ${path}`), {
      code: 'ENOENT',
    });
  const raw = await readFile(path);
  return { raw, birthtime: info.birthtime, mtime: info.mtime };
}

/** The first free `<base>[-n].md` in `dir`, or the existing path when it is that name. */
async function resolveUniqueName(
  dir: string,
  baseName: string,
  existingPath: string | undefined,
): Promise<{ id: string; absolutePath: string; filename: string }> {
  const base = normalizeCloudAttachmentFilenameStem(baseName) || 'item';
  for (let counter = 1; ; counter += 1) {
    const id = counter === 1 ? base : `${base}-${counter}`;
    const filename = `${id}.md`;
    const absolutePath = join(dir, filename);
    if (existingPath !== undefined && absolutePath === existingPath)
      return { id, absolutePath, filename };
    try {
      await lstat(absolutePath);
    } catch (error) {
      if (!isMissing(error)) throw error;
      return { id, absolutePath, filename };
    }
  }
}

const READ_ATTEMPTS = 3;

/** Folders this process confirmed durable. */
const confirmedFolders: ConfirmedFolders = new Map();

/** The notes and prompts host the daemon's `core.workspace.item.*` serves. */
export function createDaemonWorkspaceTextItemsHost(
  options: DaemonWorkspaceTextItemsHostOptions,
): CoreWorkspaceTextItemsHost {
  const { dataRoot, files } = options;
  const workspacesRoot = join(dataRoot, 'workspaces');
  const ownership = options.ownership ?? STORAGE_OWNERSHIP;
  const readers = createW5RecordImageReaders({
    root: () => workspacesRoot,
    store: { read: readNodeW5File },
  });
  const index = readers.index(() => undefined);
  const worktreeLists = readers.worktrees((row) => row);

  function folder(
    scope: CoreWorkspaceItemAdmittedScope,
    kind: CoreWorkspaceTextItemKind,
  ): string {
    // The router only asks for a workspace-level scope; anything else, or a
    // Cowork, Bot or app-managed workspace, is not this store's.
    if (scope.scopeClass !== 'code' || scope.worktreeId !== null)
      throw itemUnavailable(kind);
    const dir = workspaceTextItemsFolder(dataRoot, scope.workspaceId, kind);
    if (dir === null) throw itemUnavailable(kind);
    return dir;
  }

  /** The store's folder once the W5 index lists the workspace as a code workspace. */
  async function servedFolder(
    scope: CoreWorkspaceItemAdmittedScope,
    kind: CoreWorkspaceTextItemKind,
  ): Promise<string> {
    const dir = folder(scope, kind);
    // Never read or write through a link planted on the way to the store.
    for (const path of [
      workspacesRoot,
      join(workspacesRoot, scope.workspaceId),
      dir,
    ]) {
      try {
        if ((await lstat(path)).isSymbolicLink()) throw itemUnavailable(kind);
      } catch (error) {
        if (isMissing(error)) break;
        throw error;
      }
    }
    const read = await index.readStored();
    if (read.authority === 'unreadable') throw storeUnavailable();
    const entry = read.entries.find(({ id }) => id === scope.workspaceId);
    if (!entry || entry.type === 'cowork') throw itemUnavailable(kind);
    return dir;
  }

  function writeRefusal(kind: CoreWorkspaceTextItemKind): Error | null {
    if (!files)
      return new CanopyOperationError({
        kind: 'capability_unavailable',
        message: 'This daemon does not save workspace notes or prompts.',
        retry: { kind: 'never' },
      });
    const decision = evaluateDaemonStorageWrite(
      STORE[kind],
      ownership,
      options.platform,
    );
    if (decision.allowed) return null;
    return new CanopyOperationError(
      {
        kind: 'failed_precondition',
        message: new StorageWriteRefusedError(
          STORE[kind],
          'daemon',
          decision.reason,
        ).message,
        retry: { kind: 'never' },
      },
      new StorageWriteRefusedError(STORE[kind], 'daemon', decision.reason),
    );
  }

  function requireFiles(
    kind: CoreWorkspaceTextItemKind,
  ): DaemonWorkspaceTextItemFilePorts {
    const refusal = writeRefusal(kind);
    if (refusal !== null || !files) throw refusal ?? itemUnavailable(kind);
    return files;
  }

  async function ensureFolder(
    dir: string,
    ports: DaemonWorkspaceTextItemFilePorts,
  ): Promise<void> {
    const chain: FolderChainPorts = {
      mkdir: (path) => mkdir(path, { recursive: true }),
      identity: async (path) => {
        const stats = await stat(path, { bigint: true });
        if (!stats.isDirectory())
          throw Object.assign(new Error(`ENOTDIR: not a directory, ${path}`), {
            code: 'ENOTDIR',
          });
        return folderIdentityOf(stats);
      },
      dirname,
      flush: ports.flushDirectory,
    };
    await ensureFolderChainDurable([resolve(dir)], chain, {
      dataRoot: resolve(dataRoot),
      confirmed: confirmedFolders,
    });
  }

  async function writeIndex(
    dir: string,
    items: Record<string, IndexEntry>,
    ports: DaemonWorkspaceTextItemFilePorts,
    beforeRename: () => Promise<void>,
  ): Promise<void> {
    await ensureFolder(dir, ports);
    await ports.installItemFile(
      join(dir, INDEX_FILENAME),
      JSON.stringify({ version: 1, items }, null, 2),
      beforeRename,
    );
  }

  async function liveWorktrees(
    workspaceId: string,
  ): Promise<Map<string, LiveWorktree>> {
    const byId = new Map<string, LiveWorktree>();
    try {
      const read = await worktreeLists.read(workspaceId);
      if (read.authority !== 'ok') return byId;
      for (const row of read.worktrees)
        byId.set(row.uuid, { uuid: row.uuid, branchName: row.branchName });
      // Current IDs were inserted first, so they win over another row's alias.
      for (const row of read.worktrees)
        for (const reference of worktreeSavedReferencesOfRow(row))
          if (!byId.has(reference))
            byId.set(reference, { uuid: row.uuid, branchName: row.branchName });
    } catch {
      // Origins are decoration; an unreadable list leaves them as stored.
    }
    return byId;
  }

  /** Whether the store holds a file named exactly `<name>.md` (not a case-folded spelling). */
  async function isStoredName(dir: string, name: string): Promise<boolean> {
    try {
      return (await readdir(dir)).includes(`${name}.md`);
    } catch (error) {
      if (isMissing(error)) return false;
      throw error;
    }
  }

  async function list(
    scope: CoreWorkspaceItemAdmittedScope,
    kind: CoreWorkspaceTextItemKind,
  ): Promise<readonly CoreWorkspaceTextItemEntry[]> {
    const dir = await servedFolder(scope, kind);
    const { items: stored, beforeRename } = await readIndex(dataRoot, dir);
    const worktrees = await liveWorktrees(scope.workspaceId);
    let fileNames: string[];
    try {
      fileNames = (await readdir(dir, { withFileTypes: true }))
        .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
        .map((entry) => entry.name);
    } catch (error) {
      // No successful scan means no evidence that any item was removed.
      if (errnoCode(error) === 'ENOENT') return [];
      throw storeUnavailable();
    }
    const nextIndex: Record<string, IndexEntry> = {};
    let indexDirty = false;
    const entries: CoreWorkspaceTextItemEntry[] = [];
    for (const filename of fileNames) {
      const id = filename.slice(0, -3);
      let file: Awaited<ReturnType<typeof readItemFile>>;
      try {
        file = await readItemFile(join(dir, filename));
      } catch {
        // A file that cannot be read now is left out of the list, as main's
        // list did, but keeps its index entry until it is gone.
        const kept = indexEntry(stored, id);
        if (kept !== undefined) nextIndex[id] = kept;
        continue;
      }
      let entry = indexEntry(stored, id);
      if (entry === undefined) {
        // Adopt a hand-dropped Markdown file, without an origin.
        entry = {
          id,
          filename,
          title: titleFromContent(kind, id, file.raw.toString('utf8')),
          createdAt: file.birthtime.toISOString(),
          updatedAt: file.mtime.toISOString(),
        };
        indexDirty = true;
      }
      const { origin, liveBranchName } = resolveOrigin(entry, worktrees);
      if (
        liveBranchName !== undefined &&
        entry.originBranchName !== liveBranchName
      ) {
        entry = { ...entry, originBranchName: liveBranchName };
        indexDirty = true;
      }
      nextIndex[id] = entry;
      entries.push({
        name: id,
        title: entry.title,
        createdAt: entry.createdAt,
        updatedAt: entry.updatedAt,
        fileCreatedAt: file.birthtime.toISOString(),
        fileUpdatedAt: file.mtime.toISOString(),
        origin,
        raw: file.raw,
      });
    }
    if (
      indexDirty ||
      Object.keys(stored).length !== Object.keys(nextIndex).length
    ) {
      // Best-effort write-behind, and only while this daemon may write.
      if (files && writeRefusal(kind) === null)
        await writeIndex(dir, nextIndex, files, beforeRename).catch(
          () => undefined,
        );
    }
    return entries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async function readOnce(
    dir: string,
    scope: CoreWorkspaceItemAdmittedScope,
    kind: CoreWorkspaceTextItemKind,
    name: string,
    path: string,
  ): Promise<CoreWorkspaceTextItemDocument> {
    const file = await readItemFile(path);
    const text = file.raw.toString('utf8');
    const content =
      kind === 'prompt' ? parseFrontmatterAndBody(text).body : text;
    const entry = indexEntry((await readIndex(dataRoot, dir)).items, name);
    const origin =
      entry === undefined
        ? {}
        : resolveOrigin(entry, await liveWorktrees(scope.workspaceId)).origin;
    return {
      name,
      title: entry?.title ?? titleFromContent(kind, name, text),
      createdAt: entry?.createdAt ?? file.birthtime.toISOString(),
      updatedAt: entry?.updatedAt ?? file.mtime.toISOString(),
      fileCreatedAt: file.birthtime.toISOString(),
      fileUpdatedAt: file.mtime.toISOString(),
      origin,
      raw: file.raw,
      content,
    };
  }

  async function read(
    scope: CoreWorkspaceItemAdmittedScope,
    kind: CoreWorkspaceTextItemKind,
    name: string,
  ): Promise<CoreWorkspaceTextItemDocument | null> {
    const dir = await servedFolder(scope, kind);
    const path = join(dir, `${name}.md`);
    if (dirname(path) !== dir) return null;
    for (let attempt = 1; ; attempt += 1) {
      const before = await fileVersion(path);
      if (before === null) return null;
      let document: CoreWorkspaceTextItemDocument;
      try {
        document = await readOnce(dir, scope, kind, name, path);
      } catch (error) {
        if (isMissing(error)) return null;
        throw error;
      }
      // The revision bytes must be the version the content came from, or an
      // update at that revision could overwrite an edit the caller never saw.
      if (before === (await fileVersion(path)))
        return (await isStoredName(dir, name)) ? document : null;
      if (attempt === READ_ATTEMPTS)
        throw new Error(`The ${kind} changed while it was read.`);
    }
  }

  return {
    storeKey: (scope, kind) => folder(scope, kind),
    list,
    read,
    admitWrite(scope, kind) {
      folder(scope, kind);
      requireFiles(kind);
    },
    async save(scope, kind, input) {
      const ports = requireFiles(kind);
      const dir = await servedFolder(scope, kind);
      await ensureFolder(dir, ports);
      const { items: stored, beforeRename } = await readIndex(dataRoot, dir);
      const existing =
        input.name !== null ? indexEntry(stored, input.name) : undefined;
      // A stored but never indexed item is edited in place, not duplicated.
      const existingPath =
        existing !== undefined
          ? join(dir, existing.filename)
          : input.name !== null
            ? join(dir, `${input.name}.md`)
            : undefined;
      const target = await resolveUniqueName(
        dir,
        input.title || input.name || kind,
        existingPath,
      );
      const renamedFrom =
        existingPath !== undefined &&
        target.absolutePath !== existingPath &&
        dirname(existingPath) === dir
          ? existingPath
          : undefined;
      const title = input.title.trim() || target.id.replace(/-/g, ' ');
      const raw =
        kind === 'prompt'
          ? `---\ntitle: ${JSON.stringify(title)}\ntags: []\n---\n${input.content}`
          : input.content;
      // An edit the user may not make is refused before anything is written.
      if (target.absolutePath === existingPath)
        await access(target.absolutePath, constants.W_OK).catch(
          (error: unknown) => {
            if (errnoCode(error) !== 'ENOENT') throw error;
          },
        );
      await ports.installItemFile(target.absolutePath, raw, beforeRename);

      const now = new Date().toISOString();
      let entry: IndexEntry = {
        id: target.id,
        filename: target.filename,
        title,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      };
      // An edit keeps its origin; a new item records the live worktree it came from.
      if (existing?.originWorktreeId !== undefined) {
        entry = {
          ...entry,
          originWorktreeId: existing.originWorktreeId,
          ...(existing.originBranchName !== undefined
            ? { originBranchName: existing.originBranchName }
            : {}),
        };
      } else if (input.originWorktreeId !== null && existing === undefined) {
        const live = (await liveWorktrees(scope.workspaceId)).get(
          input.originWorktreeId,
        );
        if (live !== undefined)
          entry = {
            ...entry,
            originWorktreeId: input.originWorktreeId,
            originBranchName: live.branchName,
          };
      }
      if (existing !== undefined && existing.id !== entry.id)
        delete stored[existing.id];
      stored[entry.id] = entry;
      await writeIndex(dir, stored, ports, beforeRename).catch(
        indexUpdateFailed,
      );
      // A rename commits in data-safe order: the new file, then its index
      // entry, and only once both are flushed the original goes. A failure
      // before this point leaves the previous copy in place.
      if (renamedFrom !== undefined) {
        await rm(renamedFrom, { force: true });
        await ports.flushDirectory(dir);
      }
      return target.id;
    },
    async delete(scope, kind, name) {
      const ports = requireFiles(kind);
      const dir = await servedFolder(scope, kind);
      const path = join(dir, `${name}.md`);
      if (dirname(path) !== dir) throw new Error(`Invalid ${kind} id`);
      // Before the unlink, so a folder chain that cannot be made durable
      // fails the delete with nothing changed.
      await ensureFolder(dir, ports);
      const { items: stored, beforeRename } = await readIndex(dataRoot, dir);
      await beforeRename();
      await rm(path, { force: true });
      if (indexEntry(stored, name) === undefined) {
        await ports.flushDirectory(dir);
        return;
      }
      delete stored[name];
      await writeIndex(dir, stored, ports, beforeRename).catch(
        indexUpdateFailed,
      );
    },
  };
}
