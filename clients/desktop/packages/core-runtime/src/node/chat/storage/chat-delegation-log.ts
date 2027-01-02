import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import {
  isAgentDelegationTranscriptItem,
  type AgentDelegationTranscriptItem,
} from '@canopy/protocol/delegation';
import {
  recordChatStorageAtomicReplacement,
  recordChatStorageFileSync,
  recordChatStorageFileWrite,
} from '../chat-storage-activity';
import {
  assertTranscriptIdentity,
  type CreatedArtifacts,
} from './chat-transcript-artifacts';
import { fsyncDirectory } from './directory-sync';
import { isErrnoException } from '../../type-guards';
import { chatChildDeleteFence } from './chat-child-delete-fence';
import { confinedFsFor, errorCodeOf, type ConfinedFs } from './confined-fs';

export interface DelegationRun {
  readonly delegationId: string;
  readonly runGeneration: number;
}

export interface DelegationRunItems {
  readonly run: DelegationRun;
  readonly items: readonly AgentDelegationTranscriptItem[];
}

const COMPACT_MIN_BYTES = 1024 * 1024;

interface LogLine {
  readonly v: 1;
  readonly item: AgentDelegationTranscriptItem;
}

interface LogStats {
  fileBytes: number;
  endsWithNewline: boolean;
  readonly liveLineBytes: Map<string, number>;
  liveBytes: number;
}

function serializeLine(item: AgentDelegationTranscriptItem): string {
  const line: LogLine = { v: 1, item };
  return `${JSON.stringify(line)}\n`;
}

function parseLine(text: string): AgentDelegationTranscriptItem | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    !('v' in parsed) ||
    parsed.v !== 1 ||
    !('item' in parsed) ||
    !isAgentDelegationTranscriptItem(parsed.item)
  )
    return undefined;
  return parsed.item;
}

function liveItems(text: string): AgentDelegationTranscriptItem[] {
  const items = new Map<string, AgentDelegationTranscriptItem>();
  for (const line of text.split('\n')) {
    if (!line) continue;
    const item = parseLine(line);
    if (item) items.set(item.id, item);
  }
  return Array.from(items.values()).sort(
    (left, right) => left.sequence - right.sequence,
  );
}

function assertRun(run: DelegationRun): void {
  if (
    typeof run.delegationId !== 'string' ||
    run.delegationId.length === 0 ||
    run.delegationId.length > 512 ||
    !Number.isSafeInteger(run.runGeneration) ||
    run.runGeneration < 1
  )
    throw new Error('Invalid delegation run');
}

export class ChatDelegationLogs {
  private readonly stats = new Map<string, LogStats>();
  private readonly tails = new Map<string, Promise<unknown>>();
  private readonly deleteFence: ReturnType<typeof chatChildDeleteFence>;
  private readonly files: ConfinedFs;

  public constructor(
    private readonly transcriptsRoot: string,
    private readonly readOnly = false,
    private readonly sealed = false,
  ) {
    this.deleteFence = chatChildDeleteFence(transcriptsRoot);
    this.files = confinedFsFor(transcriptsRoot);
  }

  private directory(chatId: string): string {
    assertTranscriptIdentity(chatId);
    return join(this.transcriptsRoot, 'delegations', chatId);
  }

  public path(chatId: string, run: DelegationRun): string {
    assertRun(run);
    const name = createHash('sha256')
      .update(run.delegationId)
      .digest('hex')
      .slice(0, 32);
    return join(
      this.directory(chatId),
      `${name}.${String(run.runGeneration)}.jsonl`,
    );
  }

  private async makeDirectory(chatId: string): Promise<string | undefined> {
    return this.files.mkdir(this.directory(chatId), { recursive: true });
  }

  private async syncNewEntries(
    chatId: string,
    made: string | undefined,
  ): Promise<void> {
    const directory = this.directory(chatId);
    await fsyncDirectory(directory);
    if (made === undefined) return;
    await fsyncDirectory(join(this.transcriptsRoot, 'delegations'));
    if (made !== directory) await fsyncDirectory(this.transcriptsRoot);
  }

  private assertWritable(): void {
    if (this.readOnly) throw new Error('Delegation log store is read-only');
  }

  private assertUnsealed(): void {
    if (this.sealed)
      throw new Error('A workflow chat scope keeps no legacy delegation logs');
  }

  private serial<T>(path: string, work: () => Promise<T>): Promise<T> {
    const next = (this.tails.get(path) ?? Promise.resolve())
      .catch(() => undefined)
      .then(work);
    this.tails.set(path, next);
    const cleanup = (): void => {
      if (this.tails.get(path) === next) this.tails.delete(path);
    };
    void next.then(cleanup, cleanup);
    return next;
  }

  private async readText(path: string): Promise<string | undefined> {
    try {
      return await this.files.readFile(path, 'utf8');
    } catch (error) {
      if (isErrnoException(error) && error.code === 'ENOENT') return undefined;
      throw error;
    }
  }

  private async loadStats(path: string): Promise<LogStats> {
    const cached = this.stats.get(path);
    if (cached) return cached;
    const text = (await this.readText(path)) ?? '';
    const liveLineBytes = new Map<string, number>();
    for (const item of liveItems(text))
      liveLineBytes.set(item.id, Buffer.byteLength(serializeLine(item)));
    const stats: LogStats = {
      fileBytes: Buffer.byteLength(text),
      endsWithNewline: text.length === 0 || text.endsWith('\n'),
      liveLineBytes,
      liveBytes: Array.from(liveLineBytes.values()).reduce(
        (total, bytes) => total + bytes,
        0,
      ),
    };
    this.stats.set(path, stats);
    return stats;
  }

  public async append(
    chatId: string,
    run: DelegationRun,
    items: readonly AgentDelegationTranscriptItem[],
  ): Promise<void> {
    this.assertWritable();
    this.assertUnsealed();
    if (items.length === 0) return;
    for (const item of items)
      if (!isAgentDelegationTranscriptItem(item))
        throw new Error('Invalid delegation transcript item');
    const path = this.path(chatId, run);
    await this.serial(path, async () => {
      if (this.deleteFence.isDeleted(chatId)) return;
      const stats = await this.loadStats(path);
      const lines = items.map(serializeLine);
      const text = (stats.endsWithNewline ? '' : '\n') + lines.join('');
      const created = stats.fileBytes === 0;
      const made = created ? await this.makeDirectory(chatId) : undefined;
      this.stats.delete(path);
      const handle = await this.files.open(path, 'a', 0o600);
      try {
        await handle.writeFile(text);
        await handle.sync();
      } finally {
        await handle.close();
      }
      const bytes = Buffer.byteLength(text);
      recordChatStorageFileWrite(path, bytes, true);
      recordChatStorageFileSync(path);
      if (created) await this.syncNewEntries(chatId, made);
      stats.fileBytes += bytes;
      stats.endsWithNewline = true;
      items.forEach((item, index) => {
        const lineBytes = Buffer.byteLength(lines[index]);
        stats.liveBytes += lineBytes - (stats.liveLineBytes.get(item.id) ?? 0);
        stats.liveLineBytes.set(item.id, lineBytes);
      });
      this.stats.set(path, stats);
      if (
        stats.fileBytes >= COMPACT_MIN_BYTES &&
        stats.fileBytes > stats.liveBytes * 2
      )
        await this.compactLocked(path, stats);
    });
  }

  private async writeAtomically(
    path: string,
    items: readonly AgentDelegationTranscriptItem[],
  ): Promise<number> {
    const temporary = `${path}.${randomUUID()}.tmp`;
    const text = items.map(serializeLine).join('');
    const handle = await this.files.open(temporary, 'wx', 0o600);
    try {
      await handle.writeFile(text);
      await handle.sync();
    } catch (error) {
      await handle.close();
      await this.files.rm(temporary, { force: true });
      throw error;
    }
    await handle.close();
    try {
      await this.files.rename(temporary, path);
    } catch (error) {
      await this.files.rm(temporary, { force: true });
      throw error;
    }
    const bytes = Buffer.byteLength(text);
    recordChatStorageFileWrite(path, bytes, true);
    recordChatStorageFileSync(path);
    recordChatStorageAtomicReplacement(path);
    return bytes;
  }

  private async compactLocked(path: string, stats: LogStats): Promise<void> {
    const items = liveItems((await this.readText(path)) ?? '');
    const bytes = await this.writeAtomically(path, items);
    await fsyncDirectory(join(path, '..'));
    stats.fileBytes = bytes;
    stats.endsWithNewline = true;
  }

  public async read(
    chatId: string,
    run: DelegationRun,
    options?: { forMigration: boolean },
  ): Promise<AgentDelegationTranscriptItem[]> {
    const path = this.path(chatId, run);
    if (options?.forMigration) this.assertUnsealed();
    if (this.sealed) return [];
    return this.serial(path, async () => {
      const text = await this.readText(path);
      if (text === undefined) return [];
      const items = liveItems(text);
      if (options?.forMigration && !items.length)
        throw new Error('Empty migration delegation log');
      return items;
    });
  }

  public async has(chatId: string, run: DelegationRun): Promise<boolean> {
    if (this.sealed) return false;
    try {
      await this.files.stat(this.path(chatId, run));
      return true;
    } catch (error) {
      if (isErrnoException(error) && error.code === 'ENOENT') return false;
      throw error;
    }
  }

  public async copyRun(
    sourceChatId: string,
    targetChatId: string,
    run: DelegationRun,
    destination: ChatDelegationLogs,
    created?: CreatedArtifacts,
  ): Promise<void> {
    destination.assertWritable();
    if (
      this.transcriptsRoot === destination.transcriptsRoot &&
      sourceChatId === targetChatId
    )
      return;
    const items = await this.read(sourceChatId, run);
    if (items.length === 0) return;
    destination.assertUnsealed();
    const target = destination.path(targetChatId, run);
    await destination.serial(target, async () => {
      const made = await destination.makeDirectory(targetChatId);
      const existed = await destination.files.stat(target).then(
        () => true,
        (error: unknown) => {
          if (errorCodeOf(error) === 'ENOENT') return false;
          throw error;
        },
      );
      await destination.writeAtomically(target, items);
      destination.stats.delete(target);
      await destination.syncNewEntries(targetChatId, made);
      if (!existed) created?.add(target, destination.files);
      created?.deferFenceRestore(destination.deleteFence, targetChatId);
    });
  }

  public async remove(chatId: string): Promise<void> {
    await this.retire(chatId);
    await this.files.rm(this.directory(chatId), {
      recursive: true,
      force: true,
    });
  }

  public async retire(chatId: string): Promise<void> {
    this.assertWritable();
    const directory = this.directory(chatId);
    const inChat = (path: string): boolean =>
      path.startsWith(`${directory}/`) || path.startsWith(`${directory}\\`);
    await this.deleteFence.retire(chatId);
    await Promise.allSettled(
      Array.from(this.tails)
        .filter(([path]) => inChat(path))
        .map(([, tail]) => tail),
    );
    for (const path of Array.from(this.stats.keys()))
      if (inChat(path)) this.stats.delete(path);
  }
}
