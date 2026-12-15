import { constants } from 'node:fs';
import { lstat, open, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type {
  ForceMcpRemovalResult,
  McpRemovalCandidatesResult,
} from '@canopy/protocol/mcp-removal';
import type { PlatformSecureFileServices } from '../../platform/platform-services';
import { CanopyOperationError } from '../../runtime/errors';
import { McpServerDiskRepository } from './mcp-server-repository';
import type { CoreMcpRemovalHost } from './mcp-removal-handlers';

const DEVICE_ID_RE = /^[a-f0-9-]{1,256}$/;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const COUNTER_RE = /^\d{1,64}$/;
const TIMESTAMP_RE = /^-?\d{1,64}$/;
const RECEIPT_MAX_BYTES = 128 * 1024;
const MAX_RECEIPTS = 128;
const MAX_CANDIDATES = 256;

interface LeafIdentity {
  device: string;
  inode: string;
  birth: string;
  modified: string;
  size: string;
}

interface RemovalReceipt {
  version: 1;
  serverId: string;
  recoveryId: string;
  source: LeafIdentity | null;
  configIds: string[] | null;
  custody: boolean;
  credentials: boolean;
  index: 'pending' | 'unresolved' | 'complete';
}

const LEAF_IDENTITY_KEYS = new Set([
  'device',
  'inode',
  'birth',
  'modified',
  'size',
]);
const RECEIPT_KEYS = new Set([
  'version',
  'serverId',
  'recoveryId',
  'source',
  'configIds',
  'custody',
  'credentials',
  'index',
]);

type RemovalLeaf =
  | { kind: 'absent' }
  | { kind: 'file'; identity: LeafIdentity }
  | { kind: 'unexpected' };

class RemovalEvidenceError extends Error {
  constructor(readonly code: string) {
    super(
      'Device MCP removal could not continue. Inspect the removal recovery before retrying.',
    );
    this.name = 'RemovalEvidenceError';
  }
}

class RemovalRefusedError extends Error {
  constructor(readonly code: string) {
    super(
      "Couldn't delete this MCP server safely. Use repair to check it and remove it.",
    );
    this.name = 'RemovalRefusedError';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isAbsentError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'ENOENT'
  );
}

function parseDeviceId(value: unknown): string {
  if (typeof value !== 'string' || !DEVICE_ID_RE.test(value)) {
    throw new Error('Invalid MCP device server ID.');
  }
  return value;
}

function parseRecoveryId(value: unknown): string {
  if (typeof value !== 'string' || !UUID_RE.test(value)) {
    throw new Error('Invalid MCP removal recovery ID.');
  }
  return value;
}

function parseLeafIdentity(value: unknown): LeafIdentity {
  if (!isRecord(value)) throw new Error('Invalid leaf identity.');
  const keys = Object.keys(value);
  if (
    keys.length !== LEAF_IDENTITY_KEYS.size ||
    !keys.every((key) => LEAF_IDENTITY_KEYS.has(key))
  ) {
    throw new Error('Invalid leaf identity keys.');
  }
  const { device, inode, birth, modified, size } = value;
  if (
    typeof device !== 'string' ||
    !COUNTER_RE.test(device) ||
    typeof inode !== 'string' ||
    !COUNTER_RE.test(inode) ||
    typeof birth !== 'string' ||
    !TIMESTAMP_RE.test(birth) ||
    typeof modified !== 'string' ||
    !TIMESTAMP_RE.test(modified) ||
    typeof size !== 'string' ||
    !COUNTER_RE.test(size)
  ) {
    throw new Error('Invalid leaf identity fields.');
  }
  return { device, inode, birth, modified, size };
}

function parseRemovalReceipt(value: unknown): RemovalReceipt {
  if (!isRecord(value)) throw new Error('Invalid removal receipt.');
  const keys = Object.keys(value);
  if (
    keys.length !== RECEIPT_KEYS.size ||
    !keys.every((key) => RECEIPT_KEYS.has(key))
  ) {
    throw new Error('Invalid removal receipt keys.');
  }
  if (value.version !== 1) throw new Error('Invalid removal receipt version.');
  const serverId = parseDeviceId(value.serverId);
  const recoveryId = parseRecoveryId(value.recoveryId);
  const source = value.source === null ? null : parseLeafIdentity(value.source);
  let configIds: string[] | null;
  if (value.configIds === null) {
    configIds = null;
  } else if (Array.isArray(value.configIds) && value.configIds.length <= 1024) {
    configIds = value.configIds.map(parseDeviceId);
    if (new Set(configIds).size !== configIds.length) {
      throw new Error('Invalid removal stage order.');
    }
  } else {
    throw new Error('Invalid removal receipt configIds.');
  }
  if (
    typeof value.custody !== 'boolean' ||
    typeof value.credentials !== 'boolean'
  ) {
    throw new Error('Invalid removal receipt flags.');
  }
  const index = value.index;
  if (index !== 'pending' && index !== 'unresolved' && index !== 'complete') {
    throw new Error('Invalid removal receipt index stage.');
  }
  if (
    (!value.custody && value.credentials) ||
    (!value.credentials && index !== 'pending')
  ) {
    throw new Error('Invalid removal stage order.');
  }
  return {
    version: 1,
    serverId,
    recoveryId,
    source,
    configIds,
    custody: value.custody,
    credentials: value.credentials,
    index,
  };
}

export interface DaemonMcpRemovalHostOptions {
  readonly dataRoot: string;
  readonly secureFiles: PlatformSecureFileServices;
  /** Optional hook reading pending MCP server uninstall IDs from preferences. */
  readonly readPendingUninstallServerIds?: () => Promise<{
    readonly serverIds: ReadonlySet<string>;
    readonly incomplete: boolean;
  }>;
}

function removalWriteInMainError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message: 'Device MCP forced removal requires the desktop credential owner.',
    retry: { kind: 'never' },
  });
}

/**
 * Read-only discovery and inspection. No force or ordinary delete through
 * this host until CAN-9055 supplies credential clearing. The separate S11a
 * file operation cannot perform credential cleanup or confirm an uninstall.
 */
export function createDaemonMcpRemovalHost(
  options: DaemonMcpRemovalHostOptions,
): CoreMcpRemovalHost {
  const repository = new McpServerDiskRepository(options.dataRoot);
  const mcpServersDir = (): string => join(options.dataRoot, 'mcp-servers');
  const evidenceRoot = (): string => join(mcpServersDir(), 'removal-evidence');

  const operationDir = (id: string): string => {
    if (!UUID_RE.test(id)) throw new RemovalEvidenceError('receipt_unusable');
    return join(evidenceRoot(), id);
  };

  const privateDirectory = async (path: string): Promise<void> => {
    if (!(await lstat(path)).isDirectory())
      throw new RemovalEvidenceError('unexpected_leaf');
    const result = await options.secureFiles.permissions({
      path,
      kind: 'directory',
      mode: 'owner-only',
      action: 'verify',
    });
    if (result.state !== 'private')
      throw new RemovalEvidenceError('unexpected_leaf');
  };

  const assertPrivateOperation = async (id: string): Promise<void> => {
    await privateDirectory(evidenceRoot());
    await privateDirectory(operationDir(id));
  };

  const readLeaf = async (path: string): Promise<RemovalLeaf> => {
    try {
      const stat = await lstat(path, { bigint: true });
      if (!stat.isFile() || stat.nlink !== BigInt(1))
        return { kind: 'unexpected' };
      return {
        kind: 'file',
        identity: {
          device: String(stat.dev),
          inode: String(stat.ino),
          birth: String(stat.birthtimeNs),
          modified: String(stat.mtimeNs),
          size: String(stat.size),
        },
      };
    } catch (error) {
      if (isAbsentError(error)) return { kind: 'absent' };
      throw new RemovalEvidenceError('leaf_unreadable');
    }
  };

  const readEvidenceLeaf = async (id: string): Promise<RemovalLeaf> => {
    await assertPrivateOperation(id);
    return readLeaf(join(operationDir(id), 'evidence'));
  };

  const readReceiptRaw = async (id: string): Promise<string> => {
    await assertPrivateOperation(id);
    const path = join(operationDir(id), 'receipt.json');
    const before = await lstat(path, { bigint: true });
    if (
      !before.isFile() ||
      before.nlink !== BigInt(1) ||
      before.size > BigInt(RECEIPT_MAX_BYTES)
    )
      throw new RemovalEvidenceError('receipt_unusable');
    // eslint-disable-next-line admitted-writers/no-unadmitted-write -- Read-only O_RDONLY | O_NOFOLLOW receipt inspection; this module never writes mcp_removal_evidence; remove when mcp_removal_evidence flips to daemon ownership.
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
        throw new RemovalEvidenceError('receipt_unusable');
      const data = Buffer.alloc(RECEIPT_MAX_BYTES + 1);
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
      if (offset > RECEIPT_MAX_BYTES)
        throw new RemovalEvidenceError('receipt_unusable');
      return data.subarray(0, offset).toString('utf8');
    } finally {
      await handle.close();
    }
  };

  const listReceipts = async (): Promise<RemovalReceipt[]> => {
    try {
      await privateDirectory(evidenceRoot());
    } catch (error) {
      if (isAbsentError(error)) return [];
      throw error;
    }
    const entries = await readdir(evidenceRoot(), { withFileTypes: true });
    if (entries.length > MAX_RECEIPTS)
      throw new RemovalEvidenceError('receipt_limit');
    if (entries.some((entry) => !entry.isDirectory()))
      throw new RemovalEvidenceError('unexpected_leaf');
    const receipts: RemovalReceipt[] = [];
    for (const entry of entries) {
      const id = entry.name;
      parseRecoveryId(id);
      await assertPrivateOperation(id);
      let parsed: RemovalReceipt;
      try {
        const text = await readReceiptRaw(id);
        if (Buffer.byteLength(text, 'utf8') > RECEIPT_MAX_BYTES)
          throw new RemovalEvidenceError('receipt_unusable');
        parsed = parseRemovalReceipt(JSON.parse(text));
      } catch (error) {
        if (
          isAbsentError(error) &&
          (await readEvidenceLeaf(id)).kind === 'absent'
        )
          continue;
        throw new RemovalEvidenceError('receipt_unusable');
      }
      if (parsed.recoveryId !== id)
        throw new RemovalEvidenceError('receipt_unusable');
      receipts.push(parsed);
    }
    return receipts;
  };

  const definitionNames = async (): Promise<string[]> => {
    try {
      return await readdir(mcpServersDir());
    } catch (error) {
      if (isAbsentError(error)) return [];
      throw new RemovalRefusedError('index_unreadable');
    }
  };

  return {
    async candidates(): Promise<McpRemovalCandidatesResult> {
      const ids = new Set<string>();
      let incomplete = false;
      try {
        for (const name of await definitionNames()) {
          const match = /^server-([a-f0-9-]{1,256})\.json$/.exec(name);
          if (match?.[1]) ids.add(match[1]);
        }
      } catch {
        incomplete = true;
      }
      try {
        for (const receipt of await listReceipts()) ids.add(receipt.serverId);
      } catch {
        incomplete = true;
      }

      const discoveredIds = [...ids].sort();
      const boundedIds = new Set(discoveredIds.slice(0, MAX_CANDIDATES));
      if (discoveredIds.length > MAX_CANDIDATES) incomplete = true;

      const pending = new Set<string>();
      if (options.readPendingUninstallServerIds) {
        try {
          const result = await options.readPendingUninstallServerIds();
          if (result.incomplete) incomplete = true;
          for (const serverId of result.serverIds) {
            if (DEVICE_ID_RE.test(serverId)) {
              pending.add(serverId);
              boundedIds.add(serverId);
            }
          }
        } catch {
          incomplete = true;
        }
      }
      const sorted = [...boundedIds].sort(
        (a, b) =>
          Number(pending.has(b)) - Number(pending.has(a)) || a.localeCompare(b),
      );
      return {
        candidates: sorted.slice(0, MAX_CANDIDATES).map((serverId) => ({
          serverId,
          pendingUninstall: pending.has(serverId),
        })),
        incomplete: incomplete || sorted.length > MAX_CANDIDATES,
      };
    },

    async inspect({ serverId }) {
      parseDeviceId(serverId);
      try {
        if (!(await lstat(mcpServersDir())).isDirectory())
          throw new RemovalEvidenceError('unexpected_leaf');
      } catch (error) {
        if (!isAbsentError(error)) throw error;
      }
      const path = repository.serverPath(serverId);
      const leaf = await readLeaf(path);
      const documents = await repository.inspectRemovalDocuments(
        serverId,
        leaf.kind === 'file'
          ? leaf.identity
          : leaf.kind === 'absent'
            ? null
            : 'unexpected',
      );
      const recoveries = (await listReceipts())
        .filter((receipt) => receipt.serverId === serverId)
        .map(({ recoveryId, custody, credentials, index }) => ({
          recoveryId,
          custody,
          credentials,
          index,
        }));
      // A concurrent rename must not look like a confirmed custody stage.
      // Only durable receipt fields attest to progress, never file presence.
      if (JSON.stringify(leaf) !== JSON.stringify(await readLeaf(path)))
        throw new RemovalEvidenceError('source_changed');
      return { ...documents, recoveries };
    },

    force(): Promise<ForceMcpRemovalResult> {
      return Promise.reject(removalWriteInMainError());
    },
  };
}
