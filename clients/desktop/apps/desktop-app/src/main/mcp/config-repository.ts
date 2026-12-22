import { z } from 'zod';
import { basename, dirname } from 'node:path';
import { CanopyOperationError } from '@canopy/core-runtime';
import type { InspectMcpRemovalResult } from '@canopy/protocol/mcp-removal';
import * as fs from 'node:fs/promises';
import type {
  McpServerFile,
  McpServersIndexFile,
} from '@canopy/execution-engine/types/mcp-servers';
import { normalizeMcpServerFile } from '@canopy/execution-engine/types/mcp-servers';
import {
  classifyIndexDocument,
  classifyServerDocument,
  isAbsentError,
  isClassifiableIndexEntry,
  readDocument,
  requireMutableState,
} from './config-repository-format';
import {
  McpRemovalRefusedError,
  validateMcpRemovalId,
} from './config-removal-policy';
import {
  sameMcpRemovalLeaf,
  type McpRemovalLeaf,
  type McpRemovalLeafIdentity,
} from '@canopy/core-runtime/node/catalog/mcp-removal-evidence';

export type McpRemovalInspection = InspectMcpRemovalResult;

/** A definition's config ids as a removal reads them (CAN-10242). */
export type McpDefinitionConfigIdsRead =
  | { readonly kind: 'absent' }
  | { readonly kind: 'configs'; readonly configIds: string[] }
  | { readonly kind: 'unknown' };

/** How long main waits for the daemon's removal inspection before refusing. */
export const MCP_REMOVAL_INSPECTION_DEADLINE_MS = 15_000;

/**
 * Main's owner fence over a daemon inspection (CAN-10223): the daemon keeps
 * the pin and recomputes it under its lock; main only checks that the
 * inspection was read for this device, account and selection.
 */
interface InspectedRemoval {
  serverId: string;
  owner: string;
  expires: number;
}

/** The live leaf identity ordinary removal fences its unlink with. */
export interface McpRemovalSourceReader {
  source(serverId: string): Promise<McpRemovalLeaf>;
}

// Display-only fallback; all destructive paths classify raw documents strictly.
const legacyIndex = z.custom<McpServersIndexFile>(
  (value: unknown) =>
    typeof value === 'object' &&
    value !== null &&
    'version' in value &&
    value.version === 1 &&
    'servers' in value &&
    Array.isArray(value.servers),
);

type Disk = Pick<typeof fs, 'readdir'> & {
  readFile(path: string, encoding: 'utf8'): Promise<string>;
};

export type McpConfigProcessFileLock = <T>(
  paths: readonly string[],
  work: () => Promise<T>,
) => Promise<T>;

/**
 * Main's reads of the device config files; core-daemon is their only writer
 * (CAN-10242 W2b). Always acquire the server lease before the disk queue.
 */
export class McpConfigRepository {
  private readonly serverMutations = new Map<string, Promise<unknown>>();
  private diskMutation: Promise<unknown> = Promise.resolve();
  private readonly inspectedRemovals = new Map<string, InspectedRemoval>();

  constructor(
    private readonly paths: {
      index: () => string;
      server: (id: string) => string;
    },
    private readonly disk: Disk,
    private readonly removalSource?: McpRemovalSourceReader,
    private readonly withProcessFileLock?: McpConfigProcessFileLock,
    private readonly inspection?: {
      read(
        id: string,
        signal: AbortSignal,
      ): Promise<McpRemovalInspection & { statePin?: string | undefined }>;
      owner(): string;
      /** Defaults to `MCP_REMOVAL_INSPECTION_DEADLINE_MS`. */
      deadlineMs?: number;
    },
  ) {}

  withServerMutation<T>(id: string, mutation: () => Promise<T>): Promise<T> {
    const previous = this.serverMutations.get(id) ?? Promise.resolve();
    const next = previous.then(mutation, mutation);
    const settled = next.catch((): void => undefined);
    this.serverMutations.set(id, settled);
    void settled.then((): void => {
      if (this.serverMutations.get(id) === settled)
        this.serverMutations.delete(id);
    });
    return next;
  }

  private withDiskMutation<T>(mutation: () => Promise<T>): Promise<T> {
    const run = (): Promise<T> =>
      this.withProcessFileLock
        ? this.withProcessFileLock([this.paths.index()], mutation)
        : mutation();
    const next = this.diskMutation.then(run, run);
    this.diskMutation = next.catch((): void => undefined);
    return next;
  }

  async readIndex(): Promise<McpServersIndexFile> {
    try {
      return legacyIndex.parse(
        JSON.parse(await this.disk.readFile(this.paths.index(), 'utf8')),
      );
    } catch {
      return { version: 1, servers: [] };
    }
  }

  /** Read-only compatibility reader; mutations use `readServerForMutation`. */
  async readServer(id: string): Promise<McpServerFile> {
    const parsed: unknown = JSON.parse(
      await this.disk.readFile(this.paths.server(id), 'utf8'),
    );
    return normalizeMcpServerFile(parsed, id);
  }

  private readServerDocument(id: string): ReturnType<typeof readDocument> {
    return readDocument(() =>
      this.disk.readFile(this.paths.server(id), 'utf8'),
    );
  }

  private readIndexDocument(): ReturnType<typeof readDocument> {
    return readDocument(() => this.disk.readFile(this.paths.index(), 'utf8'));
  }

  /** Strict current server state; `undefined` only when the file is absent. */
  readServerForMutation(id: string): Promise<McpServerFile | undefined> {
    return this.withDiskMutation(
      async () =>
        requireMutableState(
          'server',
          classifyServerDocument(await this.readServerDocument(id), id),
        )?.file,
    );
  }

  /**
   * The config ids of the stored definition, read outside the shared disk
   * queue so a slow file holds up only its caller. It is opened only after
   * `lstat` shows a regular file, and counts only when it parses strictly and
   * is the same file afterwards; otherwise null.
   */
  async readDefinitionConfigIds(id: string): Promise<string[] | null> {
    const read = await this.readConfigIdsOf(id);
    return read.kind === 'configs' ? read.configIds : null;
  }

  /**
   * A removal plan's definition (`expected`), read as
   * `readDefinitionConfigIds` reads it: confirmed absent, its config ids
   * while it is still that file, or unknown (unreadable, invalid or another
   * file), so a resume never takes a guess for an absence (CAN-10242).
   */
  readPlannedDefinitionConfigIds(
    id: string,
    expected: McpRemovalLeafIdentity,
  ): Promise<McpDefinitionConfigIdsRead> {
    return this.readConfigIdsOf(id, expected);
  }

  /**
   * The config ids of the server's index row, read strictly: empty without
   * an index or a row, and an unreadable or invalid index throws, never
   * reads as empty (CAN-10242).
   */
  async readIndexRowConfigIds(id: string): Promise<string[]> {
    const index = requireMutableState(
      'index',
      classifyIndexDocument(await this.readIndexDocument()),
    );
    const row = index?.index.servers.find((server) => server.id === id);
    return (row?.configs ?? []).map((config) => config.id);
  }

  private async readConfigIdsOf(
    id: string,
    expected?: McpRemovalLeafIdentity,
  ): Promise<McpDefinitionConfigIdsRead> {
    const source = this.requireRemovalSource();
    const leafOf = async (): Promise<McpRemovalLeaf | null> => {
      try {
        return await source.source(id);
      } catch {
        return null;
      }
    };
    const unknown: McpDefinitionConfigIdsRead = { kind: 'unknown' };
    const before = await leafOf();
    if (before?.kind === 'absent') return { kind: 'absent' };
    if (before?.kind !== 'file') return unknown;
    if (
      expected !== undefined &&
      !sameMcpRemovalLeaf(expected, before.identity)
    )
      return unknown;
    const server = classifyServerDocument(
      await this.readServerDocument(id),
      id,
    );
    if (server.kind !== 'valid') return unknown;
    const after = await leafOf();
    if (
      after?.kind !== 'file' ||
      !sameMcpRemovalLeaf(before.identity, after.identity)
    )
      return unknown;
    return {
      kind: 'configs',
      configIds: server.value.file.server.configs.map((config) => config.id),
    };
  }

  private requireRemovalSource(): McpRemovalSourceReader {
    if (!this.removalSource)
      throw new Error('Device MCP removal repair is unavailable.');
    return this.removalSource;
  }

  private async definitionNames(): Promise<string[]> {
    try {
      return await this.disk.readdir(dirname(this.paths.index()));
    } catch (error) {
      if (isAbsentError(error)) return [];
      throw new McpRemovalRefusedError('index_unreadable');
    }
  }

  /**
   * Display only: local rows have definitions even when routed through an
   * account. Keep raw rows available to writers and removal repair.
   */
  private async projectPresentDefinitions(
    index: McpServersIndexFile,
  ): Promise<McpServersIndexFile> {
    if (index.servers.length === 0) return index;
    let names: Set<string>;
    try {
      // Case-insensitive volumes still open a differently cased definition.
      names = new Set(
        (await this.definitionNames()).map((name) => name.toLowerCase()),
      );
    } catch {
      // An unreadable directory cannot confirm any definition is absent.
      return index;
    }
    return {
      ...index,
      servers: index.servers.filter(
        (entry): boolean =>
          !isClassifiableIndexEntry(entry) ||
          !/^[a-f0-9-]{1,256}$/.test(entry.id) ||
          names.has(basename(this.paths.server(entry.id)).toLowerCase()),
      ),
    };
  }

  /** Read-only presentation fallback when a strict backfill is refused. */
  readIndexForPresentation(): Promise<McpServersIndexFile> {
    return this.withDiskMutation(async () =>
      this.projectPresentDefinitions(await this.readIndex()),
    );
  }

  async inspectRemoval(id: string): Promise<McpRemovalInspection> {
    validateMcpRemovalId(id);
    // A read, so it never holds the shared writer queue. The daemon does the
    // inspection and keeps its pin, which force re-derives under the daemon's
    // writer lock before any custody step, so a stale pin only refuses. Main
    // keeps only the owner the inspection was read for.
    const owner = this.inspection?.owner();
    const answer = await this.readInspection(id);
    if (
      !answer ||
      answer.serverId !== id ||
      owner === undefined ||
      owner !== this.inspection?.owner() ||
      (answer.scope === 'preserve-evidence' && !answer.statePin)
    )
      throw new CanopyOperationError({
        kind: 'unavailable',
        code: 'core.catalog.mcpServer.inspectionUnavailable',
        message:
          'Device MCP removal inspection is unavailable. No removal was attempted.',
        retry: { kind: 'same_request' },
      });
    // A daemon without the pin (revision 2) cannot serve force either.
    const { statePin, ...result } = answer;
    if (!statePin || result.scope === 'unavailable') return result;
    const now = Date.now();
    for (const [key, value] of this.inspectedRemovals)
      if (value.expires <= now) this.inspectedRemovals.delete(key);
    if (this.inspectedRemovals.size >= 64) {
      const first = this.inspectedRemovals.keys().next();
      if (!first.done) this.inspectedRemovals.delete(first.value);
    }
    this.inspectedRemovals.set(result.inspectedState, {
      serverId: id,
      owner,
      expires: now + 10 * 60 * 1000,
    });
    return result;
  }

  /**
   * Single use: true only for an unexpired inspection of this server read
   * for the current owner. Hold the server lease; the daemon then checks the
   * pin itself.
   */
  consumeInspection(id: string, token: string): boolean {
    const inspected = this.inspectedRemovals.get(token);
    this.inspectedRemovals.delete(token);
    return (
      inspected !== undefined &&
      inspected.serverId === id &&
      inspected.owner === this.inspection?.owner() &&
      inspected.expires > Date.now()
    );
  }

  /** The owner inspections are read for now; captured to fence a force. */
  inspectionOwner(): string | undefined {
    return this.inspection?.owner();
  }

  /** The daemon read, bounded: on expiry it is cancelled and refused. */
  private async readInspection(
    id: string,
  ): Promise<
    (McpRemovalInspection & { statePin?: string | undefined }) | undefined
  > {
    const inspection = this.inspection;
    if (!inspection) return undefined;
    const deadlineMs =
      inspection.deadlineMs ?? MCP_REMOVAL_INSPECTION_DEADLINE_MS;
    const cancel = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(
          new CanopyOperationError({
            kind: 'unavailable',
            code: 'core.catalog.mcpServer.inspectionUnavailable',
            message: `Device MCP removal inspection did not answer within ${deadlineMs} ms. No removal was attempted.`,
            retry: { kind: 'same_request' },
          }),
        );
        cancel.abort();
      }, deadlineMs);
    });
    try {
      return await Promise.race([inspection.read(id, cancel.signal), expired]);
    } finally {
      clearTimeout(timer);
    }
  }
}

/** Physical config/index reader; core-daemon writes these files. */
export const mcpConfigDisk: Disk = {
  readFile: (path, encoding) => fs.readFile(path, encoding),
  readdir: fs.readdir,
};
