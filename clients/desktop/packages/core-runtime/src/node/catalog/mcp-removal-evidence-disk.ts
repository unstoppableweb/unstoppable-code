import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import {
  lstat,
  mkdir,
  open,
  readdir,
  rename as renameOnce,
  stat,
  unlink,
} from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import type { PlatformSecureFileServices } from '../../platform/platform-services';
import {
  ensureFolderChainDurable,
  folderIdentityOf,
  type ConfirmedFolders,
} from '../../storage/folder-chain-durability';
import {
  McpRemovalEvidenceError,
  MCP_REMOVAL_RECEIPT_MAX_BYTES,
  type McpRemovalEvidenceHost,
  type McpRemovalLeaf,
} from './mcp-removal-evidence';

const DEVICE_ID_RE = /^[a-f0-9-]{1,256}$/;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isAbsentError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'ENOENT'
  );
}

const confirmedFolders: ConfirmedFolders = new Map();

/**
 * The daemon's writer of `<data>/mcp-servers/removal-evidence` (CAN-10223):
 * private operation folders, bounded receipts and the rename-only custody
 * move of `server-<id>.json`. Writes are plain durable `fs` calls (exclusive
 * create for a prepared receipt, temporary file plus `fsync` plus rename
 * afterwards, folder flushes), like the repository's config and index
 * writes. They do not pass the runtime writer admission: the
 * `mcp_removal_evidence` row stays `transitionOwner: legacy` until W2's bulk
 * flip of the MCP rows (recorded debt). Only the repository's locked disk
 * turns call this host.
 */
export function createMcpRemovalEvidenceDiskHost(options: {
  readonly dataRoot: string;
  readonly serverPath: (serverId: string) => string;
  readonly secureFiles: PlatformSecureFileServices;
  /** Retries transient Windows sharing violations; defaults to one rename. */
  readonly rename?: (source: string, target: string) => Promise<void>;
}): McpRemovalEvidenceHost {
  const dataRoot = resolve(options.dataRoot);
  const root = join(dataRoot, 'mcp-servers', 'removal-evidence');
  const renameFile = options.rename ?? renameOnce;
  const operation = (id: string): string => {
    if (!UUID_RE.test(id))
      throw new McpRemovalEvidenceError('receipt_unusable');
    return join(root, id);
  };
  const source = (id: string): string => {
    if (!DEVICE_ID_RE.test(id))
      throw new McpRemovalEvidenceError('receipt_unusable');
    return options.serverPath(id);
  };
  const sourceParent = async (id: string): Promise<void> => {
    try {
      if (!(await lstat(dirname(source(id)))).isDirectory())
        throw new McpRemovalEvidenceError('unexpected_leaf');
    } catch (error) {
      if (isAbsentError(error)) return;
      if (error instanceof McpRemovalEvidenceError) throw error;
      throw new McpRemovalEvidenceError('leaf_unreadable');
    }
  };
  const leaf = async (path: string): Promise<McpRemovalLeaf> => {
    try {
      const stats = await lstat(path, { bigint: true });
      if (!stats.isFile() || stats.nlink !== BigInt(1))
        return { kind: 'unexpected' };
      return {
        kind: 'file',
        identity: {
          device: String(stats.dev),
          inode: String(stats.ino),
          birth: String(stats.birthtimeNs),
          modified: String(stats.mtimeNs),
          size: String(stats.size),
        },
      };
    } catch (error) {
      if (isAbsentError(error)) return { kind: 'absent' };
      throw new McpRemovalEvidenceError('leaf_unreadable');
    }
  };
  const privateDirectory = async (
    path: string,
    action: 'verify' | 'restrict',
  ): Promise<void> => {
    if (!(await lstat(path)).isDirectory())
      throw new McpRemovalEvidenceError('unexpected_leaf');
    const result = await options.secureFiles.permissions({
      path,
      kind: 'directory',
      mode: 'owner-only',
      action,
    });
    if (result.state !== 'private')
      throw new McpRemovalEvidenceError('unexpected_leaf');
  };
  const assertPrivateOperation = async (id: string): Promise<void> => {
    await privateDirectory(root, 'verify');
    await privateDirectory(operation(id), 'verify');
  };
  const flush = async (path: string): Promise<void> => {
    if ((await options.secureFiles.syncDirectory(path)) !== 'flushed')
      throw new Error('Device MCP removal durability could not be confirmed.');
  };
  const durableFolder = (folder: string): Promise<void> =>
    ensureFolderChainDurable(
      [folder],
      {
        mkdir: (path) => mkdir(path, { recursive: true, mode: 0o700 }),
        identity: async (path) => {
          const stats = await stat(path, { bigint: true });
          if (!stats.isDirectory())
            throw new McpRemovalEvidenceError('unexpected_leaf');
          return folderIdentityOf(stats);
        },
        dirname,
        flush,
      },
      { dataRoot, confirmed: confirmedFolders },
    );
  const writeSynced = async (path: string, text: string): Promise<void> => {
    const handle = await open(path, 'wx', 0o600);
    try {
      await handle.writeFile(text, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
  };
  return {
    createOperation: async (id) => {
      const created = await mkdir(root, { recursive: true, mode: 0o700 });
      await privateDirectory(
        root,
        created === undefined ? 'verify' : 'restrict',
      );
      await durableFolder(root);
      await mkdir(operation(id), { mode: 0o700 });
      await privateDirectory(operation(id), 'restrict');
      await durableFolder(operation(id));
    },
    assertPrivateOperation,
    source: async (id) => {
      await sourceParent(id);
      return leaf(source(id));
    },
    evidence: async (id) => {
      await assertPrivateOperation(id);
      return leaf(join(operation(id), 'evidence'));
    },
    readReceipt: async (id) => {
      await assertPrivateOperation(id);
      const path = join(operation(id), 'receipt.json');
      const before = await lstat(path, { bigint: true });
      if (
        !before.isFile() ||
        before.nlink !== BigInt(1) ||
        before.size > BigInt(MCP_REMOVAL_RECEIPT_MAX_BYTES)
      )
        throw new McpRemovalEvidenceError('receipt_unusable');
      const handle = await open(
        path,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      try {
        const actual = await handle.stat({ bigint: true });
        if (
          !actual.isFile() ||
          actual.dev !== before.dev ||
          actual.ino !== before.ino ||
          actual.size !== before.size
        )
          throw new McpRemovalEvidenceError('receipt_unusable');
        const data = Buffer.alloc(MCP_REMOVAL_RECEIPT_MAX_BYTES + 1);
        let offset = 0;
        while (offset < data.length) {
          const { bytesRead } = await handle.read(
            data,
            offset,
            data.length - offset,
            offset,
          );
          if (bytesRead === 0) break;
          offset += bytesRead;
        }
        if (offset > MCP_REMOVAL_RECEIPT_MAX_BYTES)
          throw new McpRemovalEvidenceError('receipt_unusable');
        return data.subarray(0, offset).toString('utf8');
      } finally {
        await handle.close();
      }
    },
    writeReceipt: async (receipt, exclusive) => {
      await assertPrivateOperation(receipt.recoveryId);
      const text = JSON.stringify(receipt);
      if (Buffer.byteLength(text, 'utf8') > MCP_REMOVAL_RECEIPT_MAX_BYTES)
        throw new McpRemovalEvidenceError('receipt_unusable');
      const folder = operation(receipt.recoveryId);
      const target = join(folder, 'receipt.json');
      // Exclusive: the operation folder was just created with a plain
      // (non-recursive) mkdir under the lock, so nothing else names it. A
      // crash never leaves a partly written receipt under the real name.
      if (exclusive && (await leaf(target)).kind !== 'absent')
        throw new McpRemovalEvidenceError('evidence_conflict');
      const temporary = join(folder, `.receipt.json.${randomUUID()}.tmp`);
      try {
        await writeSynced(temporary, text);
        await renameFile(temporary, target);
      } catch (error) {
        await unlink(temporary).catch((): void => undefined);
        throw error;
      }
      await flush(folder);
    },
    flushReceipt: async (id) => {
      await assertPrivateOperation(id);
      await flush(operation(id));
    },
    moveToEvidence: async (serverId, id) => {
      await assertPrivateOperation(id);
      await sourceParent(serverId);
      const path = join(operation(id), 'evidence');
      if ((await leaf(path)).kind !== 'absent')
        throw new McpRemovalEvidenceError('evidence_conflict');
      if ((await leaf(source(serverId))).kind !== 'file')
        throw new McpRemovalEvidenceError('unexpected_leaf');
      // Only the holder of the repository's lock writes this exclusive
      // private slot. Native no-replace uses link+unlink, which is not a
      // custody rename. Another OS process racing inside private storage is
      // not excluded.
      await renameFile(source(serverId), path);
    },
    flushCustody: async (serverId, id, sourceExisted) => {
      await assertPrivateOperation(id);
      if (sourceExisted) await flush(dirname(source(serverId)));
      await flush(operation(id));
    },
    listOperations: async (limit) => {
      try {
        await privateDirectory(root, 'verify');
      } catch (error) {
        if (isAbsentError(error)) return [];
        throw error;
      }
      const entries = await readdir(root, { withFileTypes: true });
      if (entries.length > limit)
        throw new McpRemovalEvidenceError('receipt_limit');
      if (entries.some((entry) => !entry.isDirectory()))
        throw new McpRemovalEvidenceError('unexpected_leaf');
      return entries.map((entry) => entry.name);
    },
  };
}
