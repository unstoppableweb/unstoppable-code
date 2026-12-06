import { z } from 'zod';
import { assertMcpConfigAdmission } from './config-writer-admission';
import { basename, dirname, join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import type { InspectMcpRemovalResult } from '@canopy/protocol/mcp-removal';
import * as fs from 'node:fs/promises';
import { renameWithRetry } from '@canopy/desktop-shared/node/lib/rename-with-retry';
import type {
  McpServerData,
  McpServerFile,
  McpServerIndexEntry,
  McpServersIndexFile,
} from '@canopy/execution-engine/types/mcp-servers';
import { normalizeMcpServerFile } from '@canopy/execution-engine/types/mcp-servers';
import {
  McpConfigStateError,
  classifyIndexDocument,
  classifyServerDocument,
  indexEnvelope,
  isAbsentError,
  isClassifiableIndexEntry,
  isServerFileName,
  overlayIndexEntry,
  overlayServerDocument,
  readDocument,
  requireMutableState,
  serializeIndexOutput,
  serializeServerOutput,
  type IndexDocument,
  type DocumentRead,
} from './config-repository-format';
import {
  assertMcpRemovalUnchanged,
  filteredMcpRemovalIndex,
  McpRemovalRefusedError,
  prepareMcpRemoval,
  validateMcpRemovalId,
  type McpPreparedRemoval,
} from './config-removal-policy';
import {
  McpConfigRemovalEvidence,
  McpRemovalEvidenceError,
  sameMcpRemovalLeaf,
  type McpRemovalEvidenceHost,
  type McpRemovalLeaf,
  type McpRemovalLeafIdentity,
  type McpRemovalReceipt,
} from './config-removal-evidence';

export interface McpRemovalPlan extends McpPreparedRemoval {
  readonly source: McpRemovalLeafIdentity | null;
}

export type McpRemovalInspection = InspectMcpRemovalResult;

interface InspectedRemoval {
  serverId: string;
  source: McpRemovalLeafIdentity | null;
  indexState: string;
  expires: number;
}

function inspectedIndexState(document: DocumentRead): string {
  return 'text' in document
    ? createHash('sha256').update(document.text).digest('hex')
    : classifyIndexDocument(document).kind;
}

function removalIdentity(leaf: McpRemovalLeaf): McpRemovalLeafIdentity | null {
  if (leaf.kind === 'unexpected')
    throw new McpRemovalEvidenceError('unexpected_leaf');
  return leaf.kind === 'file' ? leaf.identity : null;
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

type Disk = Pick<typeof fs, 'writeFile' | 'mkdir' | 'unlink' | 'readdir'> & {
  readFile(path: string, encoding: 'utf8'): Promise<string>;
  rename: (
    source: string,
    target: string,
    options?: { beforeRetry?: () => void | Promise<void> },
  ) => Promise<void>;
};

/** Observes a removal step; it must not change the step's effects or order. */
type RemoveStepObserver = <T>(
  step: 'serverUnlink' | 'indexUpdate',
  run: () => Promise<T>,
) => Promise<T>;
const unobserved: RemoveStepObserver = (_step, run) => run();

/** One instance per production writer. Always acquire server lease before disk queue. */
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
    private readonly removalHost?: McpRemovalEvidenceHost,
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
    const next = this.diskMutation.then(mutation, mutation);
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
   * Finish an ordinary removal whose server file is already gone. The server
   * lease fences same-ID recreation while the stale index row is removed.
   */
  reconcileAbsent(
    id: string,
    finalize?: () => Promise<void>,
    validateCurrent?: () => Promise<void>,
  ): Promise<boolean> {
    validateMcpRemovalId(id);
    return this.withServerMutation(id, async () => {
      await validateCurrent?.();
      const absent = await this.withDiskMutation(async () => {
        this.assertAdmission();
        const server = requireMutableState(
          'server',
          classifyServerDocument(await this.readServerDocument(id), id),
        );
        if (server) return false;
        const index = requireMutableState(
          'index',
          classifyIndexDocument(await this.readIndexDocument()),
        );
        if (index?.index.servers.some((row) => row.id === id)) {
          const admitted = async (): Promise<void> => {
            await validateCurrent?.();
            this.assertAdmission();
          };
          await admitted();
          await this.writeText(
            this.paths.index(),
            filteredMcpRemovalIndex(index, id),
            admitted,
          );
        }
        return true;
      });
      if (absent) {
        await validateCurrent?.();
        await finalize?.();
      }
      return absent;
    });
  }

  /**
   * An absent index is empty only when no other server definition remains;
   * the target's own file is rewritten and indexed by this save.
   */
  private async readMutableIndex(
    id: string,
  ): Promise<IndexDocument | undefined> {
    const current = requireMutableState(
      'index',
      classifyIndexDocument(await this.readIndexDocument()),
    );
    if (current) return current;
    let names: string[];
    try {
      names = await this.disk.readdir(dirname(this.paths.index()));
    } catch (error) {
      if (isAbsentError(error)) return undefined;
      throw new McpConfigStateError(
        'index',
        'unreadable',
        error instanceof Error ? error.message : 'directory read failed',
      );
    }
    const target = basename(this.paths.server(id));
    if (names.some((name) => name !== target && isServerFileName(name)))
      throw new McpConfigStateError('index', 'orphaned', 'server files remain');
    return undefined;
  }

  /**
   * Replaces `path` by renaming a finished temporary file over it, so a crash
   * leaves the previous file or the new one, never a torn one. The temporary
   * name starts with a dot, so no reader or orphan check takes it for a server
   * definition. `admitted` is the caller's own admission check; it runs again
   * once the file is staged and before every retry of the rename, so a writer
   * whose admission went stale publishes nothing.
   */
  private async writeText(
    path: string,
    text: string,
    admitted: () => void | Promise<void>,
  ): Promise<void> {
    await this.disk.mkdir(dirname(path), { recursive: true });
    const temporary = join(
      dirname(path),
      `.${basename(path)}.${process.pid}.tmp`,
    );
    try {
      await this.disk.writeFile(temporary, text, 'utf8');
      await admitted();
      await this.disk.rename(temporary, path, { beforeRetry: admitted });
    } catch (error) {
      // The write's own error is the answer; a leftover is ignored by readers.
      await this.disk.unlink(temporary).catch((): void => undefined);
      throw error;
    }
  }

  private requireRemovalHost(): McpRemovalEvidenceHost {
    if (!this.removalHost)
      throw new Error('Device MCP removal repair is unavailable.');
    return this.removalHost;
  }

  private assertAdmission(): void {
    if (this.removalHost) this.removalHost.assertAdmission();
    else assertMcpConfigAdmission();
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

  private async readRemovalPlan(id: string): Promise<McpRemovalPlan> {
    validateMcpRemovalId(id);
    const host = this.requireRemovalHost();
    host.assertAdmission();
    const source = removalIdentity(await host.source(id));
    const server = await this.readServerDocument(id);
    const index = await this.readIndexDocument();
    const plan = prepareMcpRemoval({
      serverId: id,
      server,
      index,
      definitionNames:
        classifyIndexDocument(index).kind === 'absent'
          ? await this.definitionNames()
          : [],
    });
    if (!sameMcpRemovalLeaf(source, removalIdentity(await host.source(id))))
      throw new McpRemovalRefusedError('state_changed');
    return { ...plan, source };
  }

  /** Hold the server lease across preflight, settled external effects and commit. */
  prepareRemoval(id: string): Promise<McpRemovalPlan> {
    return this.withDiskMutation(() => this.readRemovalPlan(id));
  }

  /** Re-reads the latest index before unlink, retaining intervening other-server writes. */
  removePrepared(
    plan: McpRemovalPlan,
    observe: RemoveStepObserver = unobserved,
    validateCurrent?: () => Promise<void>,
  ): Promise<void> {
    return this.withDiskMutation(async () => {
      const latest = await this.readRemovalPlan(plan.serverId);
      assertMcpRemovalUnchanged(plan, latest);
      if (!sameMcpRemovalLeaf(plan.source, latest.source))
        throw new McpRemovalRefusedError('state_changed');
      await validateCurrent?.();
      this.requireRemovalHost().assertAdmission();
      await observe('serverUnlink', async () => {
        try {
          await this.disk.unlink(this.paths.server(plan.serverId));
        } catch (error) {
          if (!isAbsentError(error)) throw error;
        }
      });
      const indexText = latest.indexText;
      if (indexText !== null)
        await observe('indexUpdate', async () => {
          const admitted = async (): Promise<void> => {
            await validateCurrent?.();
            this.requireRemovalHost().assertAdmission();
          };
          await admitted();
          await this.writeText(this.paths.index(), indexText, admitted);
        });
    });
  }

  /** Read-only hints from filenames and receipts, never the display/index fallback. */
  removalCandidates(): Promise<{ serverIds: string[]; incomplete: boolean }> {
    return this.withDiskMutation(async () => {
      const ids = new Set<string>();
      let incomplete = false;
      try {
        for (const name of await this.definitionNames()) {
          const match = /^server-([a-f0-9-]{1,256})\.json$/.exec(name);
          if (match?.[1]) ids.add(match[1]);
        }
      } catch {
        incomplete = true;
      }
      try {
        for (const receipt of await new McpConfigRemovalEvidence(
          this.requireRemovalHost(),
        ).listReceipts())
          ids.add(receipt.serverId);
      } catch {
        incomplete = true;
      }
      const serverIds = [...ids].sort();
      return {
        serverIds: serverIds.slice(0, 256),
        incomplete: incomplete || serverIds.length > 256,
      };
    });
  }

  inspectRemoval(id: string): Promise<McpRemovalInspection> {
    validateMcpRemovalId(id);
    return this.withDiskMutation(async () => {
      const host = this.requireRemovalHost();
      const leaf = await host.source(id);
      const target =
        leaf.kind === 'unexpected'
          ? 'unexpected'
          : classifyServerDocument(await this.readServerDocument(id), id).kind;
      const indexDocument = await this.readIndexDocument();
      const index = classifyIndexDocument(indexDocument).kind;
      const recoveries = await new McpConfigRemovalEvidence(host).find(id);
      const token = randomUUID();
      const now = Date.now();
      for (const [key, value] of this.inspectedRemovals)
        if (value.expires <= now) this.inspectedRemovals.delete(key);
      if (this.inspectedRemovals.size >= 64) {
        const first = this.inspectedRemovals.keys().next();
        if (!first.done) this.inspectedRemovals.delete(first.value);
      }
      if (leaf.kind !== 'unexpected')
        this.inspectedRemovals.set(token, {
          serverId: id,
          source: removalIdentity(leaf),
          indexState: inspectedIndexState(indexDocument),
          expires: now + 10 * 60 * 1000,
        });
      return {
        serverId: id,
        target,
        index,
        inspectedState: token,
        scope: leaf.kind === 'unexpected' ? 'unavailable' : 'preserve-evidence',
        recoveries: recoveries.map((receipt) => ({
          recoveryId: receipt.recoveryId,
          custody: receipt.custody,
          credentials: receipt.credentials,
          index: receipt.index,
        })),
      };
    });
  }

  prepareForcedRemoval(id: string, token: string): Promise<McpRemovalReceipt> {
    validateMcpRemovalId(id);
    return this.withDiskMutation(async () => {
      const host = this.requireRemovalHost();
      host.assertAdmission();
      const inspected = this.inspectedRemovals.get(token);
      if (
        !inspected ||
        inspected.serverId !== id ||
        inspected.expires <= Date.now()
      )
        throw new McpRemovalRefusedError('state_changed');
      const source = removalIdentity(await host.source(id));
      if (!sameMcpRemovalLeaf(inspected.source, source))
        throw new McpRemovalRefusedError('state_changed');
      // A changed index can change the approved scope from complete removal to
      // unresolved quarantine. Require a new inspection before preparing custody.
      if (
        inspected.indexState !==
        inspectedIndexState(await this.readIndexDocument())
      )
        throw new McpRemovalRefusedError('state_changed');
      const evidence = new McpConfigRemovalEvidence(host);
      if (
        (await evidence.find(id)).some(
          (receipt) => receipt.index !== 'complete',
        )
      )
        throw new McpRemovalRefusedError('previous_removal_pending');
      const server = classifyServerDocument(
        await this.readServerDocument(id),
        id,
      );
      const configIds =
        server.kind === 'valid'
          ? server.value.file.server.configs.map((config) => config.id)
          : null;
      const boundedConfigIds =
        configIds &&
        configIds.length <= 1024 &&
        configIds.every((configId) => /^[a-f0-9-]{1,256}$/.test(configId))
          ? configIds
          : null;
      // Preparation may install a receipt and then fail to confirm durability.
      // That attempt must be resumed by recovery id, not prepared twice.
      this.inspectedRemovals.delete(token);
      const receipt = await evidence.prepare({
        serverId: id,
        source,
        configIds: boundedConfigIds,
      });
      return receipt;
    });
  }

  validateRemovalCustody(
    id: string,
    recoveryId: string,
  ): Promise<McpRemovalReceipt> {
    return this.withDiskMutation(() =>
      new McpConfigRemovalEvidence(this.requireRemovalHost()).validateCustody(
        id,
        recoveryId,
      ),
    );
  }

  takeRemovalCustody(
    id: string,
    recoveryId: string,
    validateCurrent?: () => Promise<void>,
  ): Promise<McpRemovalReceipt> {
    return this.withDiskMutation(() =>
      new McpConfigRemovalEvidence(this.requireRemovalHost()).takeCustody(
        id,
        recoveryId,
        validateCurrent,
      ),
    );
  }

  readRemovalRecovery(
    id: string,
    recoveryId: string,
  ): Promise<McpRemovalReceipt> {
    return this.withDiskMutation(() =>
      new McpConfigRemovalEvidence(this.requireRemovalHost()).assertRemoved(
        id,
        recoveryId,
      ),
    );
  }

  readRemovalReceipt(
    id: string,
    recoveryId: string,
  ): Promise<McpRemovalReceipt> {
    return this.withDiskMutation(() =>
      new McpConfigRemovalEvidence(this.requireRemovalHost()).read(
        id,
        recoveryId,
      ),
    );
  }

  /** Fence a recreated target through uninstall-only reference reconciliation. */
  reconcileRemoved<T>(
    id: string,
    recoveryId: string,
    reconcile: () => Promise<T>,
  ): Promise<T> {
    return this.withServerMutation(id, async () => {
      const receipt = await this.readRemovalRecovery(id, recoveryId);
      if (
        !receipt.custody ||
        !receipt.credentials ||
        receipt.index !== 'complete'
      )
        throw new McpRemovalEvidenceError('stage_order');
      return reconcile();
    });
  }

  confirmRemovalCredentials(
    id: string,
    recoveryId: string,
    validateCurrent?: () => Promise<void>,
  ): Promise<McpRemovalReceipt> {
    return this.withDiskMutation(() =>
      new McpConfigRemovalEvidence(
        this.requireRemovalHost(),
      ).confirmCredentials(id, recoveryId, validateCurrent),
    );
  }

  reconcileRemovalIndex(
    id: string,
    recoveryId: string,
    validateCurrent?: () => Promise<void>,
  ): Promise<McpRemovalReceipt> {
    return this.withDiskMutation(async () => {
      const host = this.requireRemovalHost();
      host.assertAdmission();
      const evidence = new McpConfigRemovalEvidence(host);
      const receipt = await evidence.assertRemoved(id, recoveryId);
      if (!receipt.credentials)
        throw new McpRemovalEvidenceError('stage_order');
      const index = classifyIndexDocument(await this.readIndexDocument());
      if (index.kind === 'valid') {
        const text = filteredMcpRemovalIndex(index.value, id);
        await evidence.assertRemoved(id, recoveryId);
        const admitted = async (): Promise<void> => {
          await validateCurrent?.();
          host.assertAdmission();
        };
        await admitted();
        if (index.value.index.servers.some((row) => row.id === id))
          await this.writeText(this.paths.index(), text, admitted);
        return evidence.confirmIndex(
          id,
          recoveryId,
          'complete',
          validateCurrent,
        );
      }
      // Mike q-11(a): quarantine only, never reconstruct/reset a shared index.
      const complete =
        index.kind === 'absent' &&
        !(await this.definitionNames()).some(isServerFileName);
      return evidence.confirmIndex(
        id,
        recoveryId,
        complete ? 'complete' : 'unresolved',
        validateCurrent,
      );
    });
  }

  /** `prepare` also gets the stored server, read strictly; absent only when no file exists. */
  save(
    id: string,
    prepare: (
      index: McpServersIndexFile,
      stored: McpServerData | undefined,
    ) => {
      server: McpServerData;
      entry: McpServerIndexEntry;
    },
    validateCurrent?: () => Promise<void>,
    options: { indexOnly?: boolean } = {},
  ): Promise<McpServerFile> {
    return this.withDiskMutation(async () => {
      this.assertAdmission();
      const index = await this.readMutableIndex(id);
      const current = requireMutableState(
        'server',
        classifyServerDocument(await this.readServerDocument(id), id),
      );
      const { server, entry } = prepare(
        index?.index ?? { version: 1, servers: [] },
        current?.file.server,
      );
      if (server.definition.id !== id || entry.id !== id)
        throw new Error('MCP server id changed during save.');
      const output = serializeServerOutput(
        overlayServerDocument(current?.raw, server),
        id,
      );
      const indexText = serializeIndexOutput(overlayIndexEntry(index, entry));
      const admitted = async (): Promise<void> => {
        await validateCurrent?.();
        this.assertAdmission();
      };
      if (!options.indexOnly) {
        await admitted();
        await this.writeText(this.paths.server(id), output.text, admitted);
      }
      await admitted();
      await this.writeText(this.paths.index(), indexText, admitted);
      return output.file;
    });
  }

  /** Physical deletion is strict even for callers without credential effects. Hold the server lease. */
  async remove(
    id: string,
    observe: RemoveStepObserver = unobserved,
  ): Promise<void> {
    await this.removePrepared(await this.prepareRemoval(id), observe);
  }

  /** Strict backfill; only the returned presentation index omits absent definitions. */
  backfill(
    needsFields: (entry: McpServerIndexEntry) => boolean,
    fieldsFor: (
      server: McpServerData,
    ) => Pick<McpServerIndexEntry, 'urlHost' | 'urlScheme'>,
  ): Promise<{ index: McpServersIndexFile; changed: boolean }> {
    return this.withDiskMutation(async () => {
      this.assertAdmission();
      const current = requireMutableState(
        'index',
        classifyIndexDocument(await this.readIndexDocument()),
      );
      if (!current)
        return { index: { version: 1, servers: [] }, changed: false };
      let changed = false;
      const servers = await Promise.all(
        current.index.servers.map(
          async (entry): Promise<McpServerIndexEntry> => {
            if (!needsFields(entry)) return entry;
            const definition = classifyServerDocument(
              await this.readServerDocument(entry.id),
              entry.id,
            );
            if (definition.kind !== 'valid') return entry;
            const fields = fieldsFor(definition.value.file.server);
            if (fields.urlHost === undefined) return entry;
            changed = true;
            return { ...entry, ...fields };
          },
        ),
      );
      if (changed) {
        const admitted = (): void => this.assertAdmission();
        admitted();
        await this.writeText(
          this.paths.index(),
          serializeIndexOutput(indexEnvelope(current.raw, servers)),
          admitted,
        );
      }
      return {
        index: await this.projectPresentDefinitions({
          ...current.index,
          servers,
        }),
        changed,
      };
    });
  }
}

/** Physical config/index adapter; mutations remain behind the repository's admission. */
export const mcpConfigDisk: Disk = {
  mkdir: fs.mkdir,
  writeFile: fs.writeFile,
  rename: renameWithRetry,
  unlink: fs.unlink,
  readFile: (path, encoding) => fs.readFile(path, encoding),
  readdir: fs.readdir,
};
