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
  readMcpServerVaultSlots,
  type McpServerVaultSlots,
} from '@canopy/protocol/mcp-servers';
import {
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

export type McpRemovalInspection = InspectMcpRemovalResult;

export const MCP_REMOVAL_INSPECTION_DEADLINE_MS = 15_000;

interface InspectedRemoval {
  serverId: string;
  owner: string;
  expires: number;
}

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
    private readonly withProcessFileLock?: McpConfigProcessFileLock,
    private readonly inspection?: {
      read(
        id: string,
        signal: AbortSignal,
      ): Promise<McpRemovalInspection & { statePin?: string | undefined }>;
      owner(): string;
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

  async readServer(id: string): Promise<McpServerFile> {
    return (await this.readServerMarked(id)).file;
  }

  async readServerMarked(id: string): Promise<{
    readonly file: McpServerFile;
    readonly vaultSlots: McpServerVaultSlots;
  }> {
    const parsed: unknown = JSON.parse(
      await this.disk.readFile(this.paths.server(id), 'utf8'),
    );
    return {
      file: normalizeMcpServerFile(parsed, id),
      vaultSlots: readMcpServerVaultSlots(parsed),
    };
  }

  private readServerDocument(id: string): ReturnType<typeof readDocument> {
    return readDocument(() =>
      this.disk.readFile(this.paths.server(id), 'utf8'),
    );
  }

  async readServerForMutation(id: string): Promise<McpServerFile | undefined> {
    return (await this.readServerForMutationMarked(id))?.file;
  }

  readServerForMutationMarked(id: string): Promise<
    | {
        readonly file: McpServerFile;
        readonly vaultSlots: McpServerVaultSlots;
      }
    | undefined
  > {
    return this.withDiskMutation(async () => {
      const doc = requireMutableState(
        'server',
        classifyServerDocument(await this.readServerDocument(id), id),
      );
      return doc === undefined
        ? undefined
        : { file: doc.file, vaultSlots: readMcpServerVaultSlots(doc.raw) };
    });
  }

  private async definitionNames(): Promise<string[]> {
    try {
      return await this.disk.readdir(dirname(this.paths.index()));
    } catch (error) {
      if (isAbsentError(error)) return [];
      throw new McpRemovalRefusedError('index_unreadable');
    }
  }

  private async projectPresentDefinitions(
    index: McpServersIndexFile,
  ): Promise<McpServersIndexFile> {
    if (index.servers.length === 0) return index;
    let names: Set<string>;
    try {
      names = new Set(
        (await this.definitionNames()).map((name) => name.toLowerCase()),
      );
    } catch {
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

  readIndexForPresentation(): Promise<McpServersIndexFile> {
    return this.withDiskMutation(async () =>
      this.projectPresentDefinitions(await this.readIndex()),
    );
  }

  async inspectRemoval(id: string): Promise<McpRemovalInspection> {
    validateMcpRemovalId(id);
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

  inspectionOwner(): string | undefined {
    return this.inspection?.owner();
  }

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

export const mcpConfigDisk: Disk = {
  readFile: (path, encoding) => fs.readFile(path, encoding),
  readdir: fs.readdir,
};
