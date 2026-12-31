import { constants as bufferConstants } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import {
  lstat,
  open,
  readdir,
  rename,
  rm,
  type FileHandle,
} from 'node:fs/promises';
import { basename, join } from 'node:path';
import {
  writeFileAtomically,
  writeFileAtomicallySync,
  syncDirectory,
} from '@canopy/execution-engine/node/lib/atomic-file';
import { damagedCopyPath } from '@canopy/execution-engine/node/lib/damaged-copies';
import type {
  WorkerTerminalRecordClient,
  WorkerTerminalRecordOp,
  WorkerTerminalRecordRetireParams,
} from '@canopy/protocol/canopy-core';
import { SHARED_CONTAINER_VIEWER_PROJECT_ID } from '@canopy/protocol/chat-targets';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { isRecord } from '../lib/type-guards';

export interface TerminalRecordOutboxEntry {
  readonly seq: number;
  readonly runId: string;
  readonly generation?: number;
  client?: WorkerTerminalRecordClient;
  sealed?: { reason: string };
  ops: WorkerTerminalRecordOp[];
  attempted?: boolean;
  quarantined?: boolean;
  discoveryFenceIds?: string[];
}

export interface TerminalRecordDiscoveryFence {
  readonly id: string;
  readonly projectId: string;
  readonly worktreeId?: string;
  activated: boolean;
  cancelled?: boolean;
}

export interface TerminalRecordScopeOutbox {
  readonly client: WorkerTerminalRecordClient;
  entries: TerminalRecordOutboxEntry[];
}

export interface TerminalRecordOutboxFile {
  readonly version: 1;
  readonly producer: 'electron_main';
  scopes: TerminalRecordScopeOutbox[];
  retirements: WorkerTerminalRecordRetireParams[];
  discoveryFences?: TerminalRecordDiscoveryFence[];
  reconciledRetirements?: string[];
  readonly runStartedAt?: number;
  merged?: string[];
  readonly publicationId?: string;
  seal?: { source?: { file: string; publicationId: string } };
}

const ADMITTED = {
  namespace: 'terminal_record_outbox',
  writer: 'electron_main',
  module: 'main/terminal/record-outbox',
} as const;
const FILE_NAME = 'terminal-record-outbox.json';
const RUN_FILE_PREFIX = 'terminal-record-outbox.run-';
const FILE_MODE = 0o600;

export function terminalRecordOutboxFileName(runId: string | null): string {
  return runId === null ? FILE_NAME : `${RUN_FILE_PREFIX}${runId}.json`;
}

function isRunFileName(name: string): boolean {
  return (
    name === basename(name) &&
    name.startsWith(RUN_FILE_PREFIX) &&
    name.endsWith('.json') &&
    !name.includes('.damaged-')
  );
}

function isOutboxArtifactName(name: string): boolean {
  const temporaryTarget = name.replace(/^\.+/, '');
  return (
    name === FILE_NAME ||
    isRunFileName(name) ||
    name.startsWith(`${FILE_NAME}.damaged-`) ||
    (name.startsWith(RUN_FILE_PREFIX) && name.includes('.json.damaged-')) ||
    (name.startsWith('.') &&
      name.endsWith('.tmp') &&
      (temporaryTarget.startsWith(`${FILE_NAME}.`) ||
        temporaryTarget.startsWith(RUN_FILE_PREFIX)))
  );
}

function errorCode(error: unknown): string | undefined {
  if (error === null || typeof error !== 'object') return undefined;
  const code: unknown = Reflect.get(error, 'code');
  return typeof code === 'string' ? code : undefined;
}

function isEntry(value: unknown): value is TerminalRecordOutboxEntry {
  return (
    isRecord(value) &&
    typeof value.seq === 'number' &&
    typeof value.runId === 'string' &&
    (value.quarantined === undefined ||
      typeof value.quarantined === 'boolean') &&
    (value.discoveryFenceIds === undefined ||
      (Array.isArray(value.discoveryFenceIds) &&
        value.discoveryFenceIds.every((id) => typeof id === 'string'))) &&
    Array.isArray(value.ops) &&
    (value.client === undefined || isClient(value.client))
  );
}

function isClient(value: unknown): value is WorkerTerminalRecordClient {
  return (
    isRecord(value) &&
    typeof value.projectId === 'string' &&
    typeof value.worktreeId === 'string' &&
    (value.legacyLayout === 'workspaces' ||
      value.legacyLayout === 'app-workspaces') &&
    (value.incarnation === null || typeof value.incarnation === 'string') &&
    (value.lifetimeId === undefined || typeof value.lifetimeId === 'string') &&
    (value.generation === undefined || typeof value.generation === 'number')
  );
}

function isScope(value: unknown): value is TerminalRecordScopeOutbox {
  return (
    isRecord(value) &&
    isClient(value.client) &&
    Array.isArray(value.entries) &&
    value.entries.every(isEntry)
  );
}

function isRetirement(
  value: unknown,
): value is WorkerTerminalRecordRetireParams {
  return (
    isRecord(value) &&
    typeof value.projectId === 'string' &&
    (value.worktreeId === undefined || typeof value.worktreeId === 'string') &&
    (value.incarnation === undefined ||
      value.incarnation === null ||
      typeof value.incarnation === 'string') &&
    (value.lifetimeIds === undefined ||
      (Array.isArray(value.lifetimeIds) &&
        value.lifetimeIds.every((id) => typeof id === 'string'))) &&
    (value.worktreeIds === undefined ||
      (Array.isArray(value.worktreeIds) &&
        value.worktreeIds.every((id) => typeof id === 'string'))) &&
    (value.generation === undefined || typeof value.generation === 'number') &&
    (value.requestedAt === undefined ||
      typeof value.requestedAt === 'number') &&
    (value.projectWide === undefined || value.projectWide === true)
  );
}

export function emptyTerminalRecordOutbox(
  runStartedAt?: number,
): TerminalRecordOutboxFile {
  return {
    version: 1,
    producer: 'electron_main',
    scopes: [],
    retirements: [],
    ...(runStartedAt !== undefined && { runStartedAt }),
  };
}

export function appendScopeOutbox(
  scopes: TerminalRecordScopeOutbox[],
  outbox: TerminalRecordScopeOutbox,
): TerminalRecordScopeOutbox {
  const { client } = outbox;
  const last = scopes
    .filter(
      (candidate) =>
        candidate.client.projectId === client.projectId &&
        candidate.client.worktreeId === client.worktreeId,
    )
    .pop();
  if (
    last &&
    last.client.incarnation === client.incarnation &&
    last.client.lifetimeId === client.lifetimeId
  ) {
    for (const entry of outbox.entries) {
      const index = last.entries.findIndex(
        (held) => held.runId === entry.runId && held.seq === entry.seq,
      );
      if (index < 0) last.entries.push(entry);
      else {
        if (last.entries[index].quarantined) entry.quarantined = true;
        entry.discoveryFenceIds = Array.from(
          new Set([
            ...(last.entries[index].discoveryFenceIds ?? []),
            ...(entry.discoveryFenceIds ?? []),
          ]),
        );
        last.entries[index] = entry;
      }
    }
    return last;
  }
  scopes.push(outbox);
  return outbox;
}

export function retainRetiredOutboxIdentities(
  retirement: WorkerTerminalRecordRetireParams,
  outbox: TerminalRecordScopeOutbox,
): boolean {
  if (
    retirement.projectId !== outbox.client.projectId ||
    (retirement.worktreeId !== undefined &&
      retirement.worktreeId !== outbox.client.worktreeId)
  )
    return false;
  const ids = new Set(retirement.lifetimeIds ?? []);
  for (const client of [
    outbox.client,
    ...outbox.entries.map((entry) => entry.client),
  ])
    if (client?.lifetimeId) ids.add(client.lifetimeId);
  if (ids.size > 0) retirement.lifetimeIds = Array.from(ids);
  if (retirement.worktreeId === undefined)
    retirement.worktreeIds = Array.from(
      new Set([...(retirement.worktreeIds ?? []), outbox.client.worktreeId]),
    );
  return true;
}

export function dropRetiredOutboxEntries(
  retirement: WorkerTerminalRecordRetireParams,
  outbox: TerminalRecordScopeOutbox,
): boolean {
  outbox.entries = outbox.entries.filter((entry) => {
    const client = entry.client ?? outbox.client;
    if (
      retirement.projectId !== client.projectId ||
      (retirement.worktreeId !== undefined &&
        retirement.worktreeId !== client.worktreeId) ||
      (retirement.worktreeIds !== undefined &&
        !retirement.worktreeIds.includes(client.worktreeId))
    )
      return true;
    const lifetimeMatches =
      client.lifetimeId !== undefined &&
      retirement.lifetimeIds?.includes(client.lifetimeId) === true;
    const incarnationMatches =
      client.lifetimeId === undefined &&
      retirement.worktreeId !== undefined &&
      typeof retirement.incarnation === 'string' &&
      retirement.incarnation === client.incarnation;
    return !lifetimeMatches && !incarnationMatches;
  });
  return outbox.entries.length === 0;
}

export interface TerminalRecordOutboxRead {
  readonly outbox: TerminalRecordOutboxFile;
  readonly runFiles: string[];
  readonly discoverySources?: readonly TerminalRecordOutboxFile[];
}

function isDiscoveryFence(
  value: unknown,
): value is TerminalRecordDiscoveryFence {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.activated === 'boolean' &&
    (value.cancelled === undefined || typeof value.cancelled === 'boolean') &&
    typeof value.projectId === 'string' &&
    (value.worktreeId === undefined || typeof value.worktreeId === 'string')
  );
}

export function terminalRecordDiscoveryFenceId(
  retirement: WorkerTerminalRecordRetireParams,
): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        retirement.projectId,
        retirement.worktreeId,
        retirement.incarnation,
        retirement.generation,
        retirement.requestedAt,
        [...(retirement.lifetimeIds ?? [])].sort(),
        [...(retirement.worktreeIds ?? [])].sort(),
      ]),
    )
    .digest('hex');
}

const RECONCILED_RETIREMENTS_MAX = 64;

export function rememberReconciledRetirements(
  outbox: TerminalRecordOutboxFile,
  ids: readonly string[],
): void {
  if (ids.length === 0) return;
  const incoming = new Set(ids);
  outbox.reconciledRetirements = [
    ...(outbox.reconciledRetirements ?? []).filter((id) => !incoming.has(id)),
    ...incoming,
  ].slice(-RECONCILED_RETIREMENTS_MAX);
}

export function reconcileTerminalRecordDiscoverySource(
  source: TerminalRecordOutboxFile,
  fences: readonly TerminalRecordDiscoveryFence[],
): void {
  const known = new Set([
    ...(source.discoveryFences ?? []).map((fence) => fence.id),
    ...source.retirements.map(terminalRecordDiscoveryFenceId),
    ...(source.reconciledRetirements ?? []),
  ]);
  for (const scope of source.scopes)
    for (const entry of scope.entries) {
      const client = entry.client ?? scope.client;
      const predecessors = fences.filter(
        (fence) =>
          !(fence.cancelled && !fence.activated) &&
          !known.has(fence.id) &&
          client.projectId === fence.projectId &&
          (fence.worktreeId === undefined ||
            client.worktreeId === fence.worktreeId),
      );
      if (predecessors.length > 0)
        entry.discoveryFenceIds = Array.from(
          new Set([
            ...(entry.discoveryFenceIds ?? []),
            ...predecessors.map((fence) => fence.id),
          ]),
        );
      entry.discoveryFenceIds = entry.discoveryFenceIds?.filter(
        (id) =>
          !fences.some(
            (fence) => fence.id === id && fence.cancelled && !fence.activated,
          ),
      );
      if (
        fences.some(
          (fence) =>
            fence.activated && entry.discoveryFenceIds?.includes(fence.id),
        )
      )
        entry.quarantined = true;
    }
}

export function mergeTerminalRecordDiscoveryFences(
  ...sources: (readonly TerminalRecordDiscoveryFence[] | undefined)[]
): TerminalRecordDiscoveryFence[] {
  const fences = new Map<string, TerminalRecordDiscoveryFence>();
  for (const source of sources)
    for (const fence of source ?? []) {
      const held = fences.get(fence.id);
      fences.set(fence.id, {
        id: fence.id,
        projectId: fence.projectId,
        ...(fence.worktreeId !== undefined && { worktreeId: fence.worktreeId }),
        activated: fence.activated || held?.activated === true,
        cancelled: fence.cancelled === true || held?.cancelled === true,
      });
    }
  return Array.from(fences.values());
}

const SCOPES_OPEN = ',"scopes":[';
const SCOPE_OPEN = '{"client":';
const ENTRIES_OPEN = ',"entries":[';

function boundedString(text: string, maxStringLength: number): string {
  if (text.length > maxStringLength)
    throw new RangeError('Invalid string length');
  return text;
}

function encodeOutbox(
  outbox: TerminalRecordOutboxFile,
  maxStringLength: number,
): Buffer {
  const { scopes, ...header } = outbox;
  const chunks: Buffer[] = [];
  const push = (text: string): void => {
    chunks.push(Buffer.from(boundedString(text, maxStringLength), 'utf8'));
  };
  push(`${JSON.stringify(header).slice(0, -1)}${SCOPES_OPEN}\n`);
  scopes.forEach(({ client, entries }, scope) => {
    push(`${SCOPE_OPEN}${JSON.stringify(client)}${ENTRIES_OPEN}\n`);
    entries.forEach((entry, index) => {
      push(
        `${JSON.stringify(entry)}${index < entries.length - 1 ? ',' : ''}\n`,
      );
    });
    push(scope < scopes.length - 1 ? ']},\n' : ']}\n');
  });
  push(']}');
  return Buffer.concat(chunks);
}

async function* fileLines(
  handle: FileHandle,
  maxStringLength: number,
): AsyncGenerator<string> {
  const chunk = Buffer.allocUnsafe(1024 * 1024);
  let pending: Buffer[] = [];
  const line = (): string =>
    boundedString(Buffer.concat(pending).toString('utf8'), maxStringLength);
  for (;;) {
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
    if (bytesRead === 0) break;
    const read = chunk.subarray(0, bytesRead);
    let start = 0;
    for (
      let end = read.indexOf(0x0a);
      end >= 0;
      end = read.indexOf(0x0a, start)
    ) {
      pending.push(Buffer.from(read.subarray(start, end)));
      yield line();
      pending = [];
      start = end + 1;
    }
    if (start < bytesRead) pending.push(Buffer.from(read.subarray(start)));
  }
  if (pending.length > 0) yield line();
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

async function decodeOutbox(
  lines: AsyncGenerator<string>,
  maxStringLength: number,
): Promise<unknown> {
  const next = async (): Promise<string | undefined> => {
    const line = await lines.next();
    return line.done ? undefined : line.value;
  };
  const first = await next();
  if (first === undefined) return undefined;
  if (!first.endsWith(SCOPES_OPEN)) {
    const rest: string[] = [first];
    for (let line = await next(); line !== undefined; line = await next())
      rest.push(line);
    return parseJson(boundedString(rest.join('\n'), maxStringLength));
  }
  const header = parseJson(`${first.slice(0, -SCOPES_OPEN.length)}}`);
  if (!isRecord(header)) return undefined;
  const scopes: { client: unknown; entries: unknown[] }[] = [];
  let scopeClosed: string | undefined = ']}';
  for (let line = await next(); line !== ']}'; line = await next()) {
    if (
      (scopes.length > 0 && scopeClosed !== ']},') ||
      line === undefined ||
      !line.startsWith(SCOPE_OPEN) ||
      !line.endsWith(ENTRIES_OPEN)
    )
      return undefined;
    const entries: unknown[] = [];
    scopes.push({
      client: parseJson(line.slice(SCOPE_OPEN.length, -ENTRIES_OPEN.length)),
      entries,
    });
    let separated = true;
    let entry = await next();
    for (; entry !== ']}' && entry !== ']},'; entry = await next()) {
      if (entry === undefined || !separated) return undefined;
      separated = entry.endsWith(',');
      const parsed = parseJson(separated ? entry.slice(0, -1) : entry);
      if (parsed === undefined) return undefined;
      entries.push(parsed);
    }
    if (entries.length > 0 && separated) return undefined;
    scopeClosed = entry;
  }
  if (scopes.length > 0 && scopeClosed !== ']}') return undefined;
  if ((await next()) !== undefined) return undefined;
  return { ...header, scopes };
}

async function readOutboxDocument(
  path: string,
  maxStringLength: number,
): Promise<unknown> {
  const handle = await open(path, 'r');
  try {
    return await decodeOutbox(
      fileLines(handle, maxStringLength),
      maxStringLength,
    );
  } finally {
    await handle.close().catch(() => undefined);
  }
}

function parseOutbox(parsed: unknown): TerminalRecordOutboxFile | null {
  if (!isRecord(parsed) || parsed.version !== 1) return null;
  if (
    isRecord(parsed.seal) &&
    (!Array.isArray(parsed.scopes) ||
      !parsed.scopes.every(isScope) ||
      !Array.isArray(parsed.retirements) ||
      !parsed.retirements.every(isRetirement))
  )
    return null;
  return {
    version: 1,
    producer: 'electron_main',
    scopes: Array.isArray(parsed.scopes) ? parsed.scopes.filter(isScope) : [],
    retirements: Array.isArray(parsed.retirements)
      ? parsed.retirements.filter(isRetirement)
      : [],
    ...(Array.isArray(parsed.discoveryFences) && {
      discoveryFences: parsed.discoveryFences.filter(isDiscoveryFence),
    }),
    ...(Array.isArray(parsed.reconciledRetirements) && {
      reconciledRetirements: parsed.reconciledRetirements.filter(
        (id): id is string => typeof id === 'string',
      ),
    }),
    ...(typeof parsed.publicationId === 'string' && {
      publicationId: parsed.publicationId,
    }),
    ...(isRecord(parsed.seal) && {
      seal: {
        ...(isRecord(parsed.seal.source) &&
          typeof parsed.seal.source.file === 'string' &&
          (parsed.seal.source.file === FILE_NAME ||
            isRunFileName(parsed.seal.source.file)) &&
          typeof parsed.seal.source.publicationId === 'string' && {
            source: {
              file: parsed.seal.source.file,
              publicationId: parsed.seal.source.publicationId,
            },
          }),
      },
    }),
    ...(typeof parsed.runStartedAt === 'number' &&
      Number.isFinite(parsed.runStartedAt) && {
        runStartedAt: parsed.runStartedAt,
      }),
    ...(Array.isArray(parsed.merged) && {
      merged: parsed.merged.filter(
        (name): name is string =>
          typeof name === 'string' && isRunFileName(name),
      ),
    }),
  };
}

function isRetiredViewer(scope: TerminalRecordScopeOutbox): boolean {
  return scope.client.projectId === SHARED_CONTAINER_VIEWER_PROJECT_ID;
}

export class TerminalRecordOutbox {
  private operations: Promise<unknown> = Promise.resolve();
  private sealed = false;
  private active = false;
  private publication: { file: string; publicationId: string } | undefined;

  private serialize<T>(run: () => Promise<T>): Promise<T> {
    const result = this.operations
      .catch(() => undefined)
      .then(async () => {
        this.assertMutable();
        this.active = true;
        try {
          return await run();
        } finally {
          this.active = false;
          this.publication = undefined;
        }
      });
    this.operations = result;
    return result;
  }

  private assertMutable(): void {
    if (this.sealed) throw new Error('Terminal outbox sealed');
  }

  private readonly maxStringLength = bufferConstants.MAX_STRING_LENGTH;

  private scrubbed(outbox: TerminalRecordOutboxFile): TerminalRecordOutboxFile {
    const copy = structuredClone(outbox);
    copy.scopes = copy.scopes.filter((scope) => !isRetiredViewer(scope));
    return copy;
  }

  public constructor(private readonly root: () => string) {}

  private path(runId: string | null = null): string {
    return join(this.root(), terminalRecordOutboxFileName(runId));
  }

  private async installScrubbed(
    path: string,
    image: TerminalRecordOutboxFile,
  ): Promise<void> {
    await writeFileAtomically(path, encodeOutbox(image, this.maxStringLength), {
      mode: FILE_MODE,
      durable: true,
      admittedWriter: ADMITTED,
      beforeInstall: () => {
        this.assertMutable();
        return Promise.resolve();
      },
    });
  }

  private async readScrubbed(
    path: string,
  ): Promise<TerminalRecordOutboxFile | null> {
    const parsed = parseOutbox(
      await readOutboxDocument(path, this.maxStringLength),
    );
    if (parsed?.scopes.some(isRetiredViewer)) {
      parsed.scopes = parsed.scopes.filter((scope) => !isRetiredViewer(scope));
      if (this.sealed) return parsed;
      await this.installScrubbed(path, parsed).catch((error: unknown) => {
        logMainProcessWarn('Could not scrub retired terminal output', {
          code: errorCode(error),
        });
      });
    }
    return parsed;
  }

  private async readOne(path: string): Promise<TerminalRecordOutboxFile> {
    try {
      const parsed = await this.readScrubbed(path);
      if (parsed) return parsed;
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return emptyTerminalRecordOutbox();
      throw error;
    }
    if (this.sealed) return emptyTerminalRecordOutbox();
    await rename(path, damagedCopyPath(path)).catch((error: unknown) => {
      if (errorCode(error) !== 'ENOENT') throw error;
    });
    return emptyTerminalRecordOutbox();
  }

  public read(
    excludeRunId?: string,
    discoveryFences: readonly TerminalRecordDiscoveryFence[] = [],
  ): Promise<TerminalRecordOutboxRead> {
    const fences = structuredClone(discoveryFences);
    return this.serialize(() => this.readNow(excludeRunId, fences));
  }

  private async readNow(
    excludeRunId?: string,
    discoveryFences: readonly TerminalRecordDiscoveryFence[] = [],
  ): Promise<TerminalRecordOutboxRead> {
    const outbox = await this.readOne(this.path());
    let names: string[] = [];
    try {
      names = (await readdir(this.root())).filter(isOutboxArtifactName);
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') throw error;
    }
    const held = new Set(outbox.merged ?? []);
    const runs: { path: string; run: TerminalRecordOutboxFile }[] = [];
    const runFiles = Array.from(held, (name) => join(this.root(), name));
    for (const name of names.sort()) {
      if (name === FILE_NAME) continue;
      const path = join(this.root(), name);
      if (!isRunFileName(name) || held.has(name)) {
        try {
          if (!this.sealed && (await lstat(path)).isFile())
            await this.readScrubbed(path);
        } catch (error) {
          if (errorCode(error) !== 'ENOENT')
            logMainProcessWarn('Could not read terminal recovery copy', {
              code: errorCode(error),
            });
        }
        continue;
      }
      if (excludeRunId !== undefined && path === this.path(excludeRunId)) {
        runFiles.push(path);
        continue;
      }
      runs.push({ path, run: await this.readOne(path) });
    }
    const startedAt = ({ run }: { run: TerminalRecordOutboxFile }): number =>
      run.runStartedAt ?? Number.NEGATIVE_INFINITY;
    runs.sort((a, b) =>
      startedAt(a) < startedAt(b)
        ? -1
        : startedAt(a) > startedAt(b)
          ? 1
          : Number(a.run.seal !== undefined) - Number(b.run.seal !== undefined),
    );
    const sources = new Map([
      [FILE_NAME, outbox],
      ...runs.map(({ path, run }): [string, TerminalRecordOutboxFile] => [
        basename(path),
        run,
      ]),
    ]);
    const replaced = new Set<string>();
    for (const { path, run } of runs) {
      const source = run.seal?.source;
      if (
        source &&
        source.file !== basename(path) &&
        sources.get(source.file)?.publicationId === source.publicationId
      )
        replaced.add(source.file);
    }
    if (replaced.has(FILE_NAME)) {
      outbox.scopes = [];
      outbox.retirements = [];
      delete outbox.discoveryFences;
      delete outbox.reconciledRetirements;
    }
    const activeSources = [
      ...(!replaced.has(FILE_NAME) ? [{ path: this.path(), run: outbox }] : []),
      ...runs.filter(({ path }) => !replaced.has(basename(path))),
    ];
    const discoverySources = activeSources.map(({ run }) => ({
      ...run,
      retirements: [...run.retirements],
      ...(run.reconciledRetirements && {
        reconciledRetirements: [...run.reconciledRetirements],
      }),
      scopes: run.scopes.map((scope) => ({
        ...scope,
        entries: [...scope.entries],
      })),
    }));
    const fences = mergeTerminalRecordDiscoveryFences(
      discoveryFences,
      ...activeSources.map(({ run }) => run.discoveryFences),
    );
    for (const source of discoverySources)
      reconcileTerminalRecordDiscoverySource(source, fences);
    if (fences.length > 0) outbox.discoveryFences = fences;
    for (const { path, run } of runs) {
      if (replaced.has(basename(path))) {
        runFiles.push(path);
        continue;
      }
      for (const retirement of run.retirements)
        for (const scope of outbox.scopes)
          dropRetiredOutboxEntries(retirement, scope);
      for (const scope of run.scopes) appendScopeOutbox(outbox.scopes, scope);
      outbox.retirements.push(...run.retirements);
      rememberReconciledRetirements(outbox, run.reconciledRetirements ?? []);
      runFiles.push(path);
    }
    outbox.merged = runFiles.map((path) => basename(path));
    return { outbox, runFiles, discoverySources };
  }

  public write(
    outbox: TerminalRecordOutboxFile,
    runId: string | null = null,
    installed?: (image: TerminalRecordOutboxFile) => void,
  ): Promise<void> {
    const snapshot = structuredClone(outbox);
    return this.serialize(async () => {
      const image = this.scrubbed(snapshot);
      if (snapshot.publicationId)
        this.publication = {
          file: terminalRecordOutboxFileName(runId),
          publicationId: snapshot.publicationId,
        };
      await writeFileAtomically(
        this.path(runId),
        encodeOutbox(image, this.maxStringLength),
        {
          mode: FILE_MODE,
          durable: true,
          admittedWriter: ADMITTED,
          beforeInstall: () => {
            this.assertMutable();
            return Promise.resolve();
          },
        },
      );
      if (!this.sealed) installed?.(image);
      this.assertMutable();
    });
  }

  public remove(runId: string | null = null): Promise<void> {
    return this.serialize(() => rm(this.path(runId), { force: true }));
  }

  public discard(paths: readonly string[]): Promise<void> {
    return this.serialize(async () => {
      for (const path of paths) {
        this.assertMutable();
        await rm(path, { force: true });
      }
      if (paths.length > 0) await syncDirectory(this.root());
    });
  }

  public seal(
    outbox: TerminalRecordOutboxFile,
    runId: string | null,
    installed?: (image: TerminalRecordOutboxFile) => void,
  ): void {
    if (this.sealed) return;
    this.sealed = true;
    const image = this.scrubbed(outbox);
    let recovered = false;
    if (this.active) {
      try {
        this.installSealImage(
          {
            ...image,
            seal: { ...(this.publication && { source: this.publication }) },
          },
          `${runId ?? randomUUID()}-seal`,
          installed,
        );
        recovered = true;
      } catch {}
    }
    try {
      this.installSealImage(image, runId, installed);
    } catch (error) {
      if (!recovered) throw error;
    }
  }

  private installSealImage(
    outbox: TerminalRecordOutboxFile,
    runId: string | null = null,
    installed?: (image: TerminalRecordOutboxFile) => void,
  ): void {
    const image = this.scrubbed(outbox);
    writeFileAtomicallySync(
      this.path(runId),
      encodeOutbox(image, this.maxStringLength),
      {
        mode: FILE_MODE,
        durable: true,
        admittedWriter: ADMITTED,
      },
    );
    installed?.(image);
  }
}
