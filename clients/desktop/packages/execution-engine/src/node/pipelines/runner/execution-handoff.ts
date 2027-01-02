import { randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import {
  copyFile,
  cp,
  mkdir,
  readdir,
  readFile,
  rm,
  stat,
} from 'node:fs/promises';
import * as path from 'node:path';
import { CanopyOperationError } from '@canopy/core-runtime';
import {
  pipelineExecutionNotFoundError,
  pipelineHandoffBusyError,
  pipelineHandoffRefusedError,
  pipelineHandoffSnapshotGoneError,
} from '@canopy/core-runtime/node/pipeline';
import type { PipelineRunnerHandoffPort } from '@canopy/core-runtime/node/pipeline/host';
import {
  WORKER_PIPELINE_DATA_CHUNK_MAX_BYTES,
  WORKER_PIPELINE_HANDOFF_ARCHIVE_MAX_BYTES,
  type WorkerPipelineExecutionHandoffExportParams,
  type WorkerPipelineExecutionHandoffExportResult,
  type WorkerPipelineExecutionHandoffImportParams,
  type WorkerPipelineExecutionHandoffImportResult,
  type WorkerPipelineHandoffArchive,
} from '@canopy/protocol/canopy-core';
import {
  exportExecutionHandoff,
  restoreExecutionHandoff,
} from '../executor/execution-handoff';
import {
  executionStoreEntries,
  isExecutionStateWriteRefusal,
} from '../executor/execution-state';
import {
  packArchive,
  parseArchive,
  sha256,
  unpackArchive,
  type ArchiveEntry,
  type ArchiveFormat,
} from './archive';

export interface PipelineRunnerProviderStores {
  readonly claude: string;
  readonly codex: string;
}

export interface PipelineRunnerHandoffStoreOptions {
  readonly providers?: PipelineRunnerProviderStores;
  readonly runTempRoot?: string;
}

export interface PipelineRunnerHandoffImportContext {
  readonly leaseHeld?: () => boolean;
}

export const PIPELINE_RUNNER_EXECUTIONS_DIR = 'pipeline-executions';

const HANDOFFS_DIR = 'pipeline-handoffs';

const EXECUTIONS = 'executions';
const TEMP = 'temp';
const CHILD_TEMP = 'child-temp';

const HANDOFF_EXECUTIONS_MAX = 256;

const EXECUTION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const CLAUDE_PROJECTS = ['providers', 'claude', 'projects'] as const;
const CODEX_SESSIONS = ['providers', 'codex', 'sessions'] as const;

const CODEX_ROLLOUTS_SCANNED_MAX = 50_000;

const HANDOFF_ARCHIVE: ArchiveFormat = {
  magic: Buffer.from('CANOPY-PIPELINE-HANDOFF/1\n'),
  maxBytes: WORKER_PIPELINE_HANDOFF_ARCHIVE_MAX_BYTES,
  refuse: {
    tooLarge: () =>
      pipelineHandoffRefusedError(
        'This workflow run is over its 64 MB handoff limit.',
      ),
    tooManyEntries: () =>
      pipelineHandoffRefusedError('This workflow run has too many files.'),
    unkeepablePath: (entryPath) =>
      pipelineHandoffRefusedError(
        `This workflow run has a file whose path can't be kept: ${entryPath}`,
      ),
    invalid: () =>
      pipelineHandoffRefusedError("This workflow run's handoff is invalid."),
  },
};

const SESSION_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function record(value: unknown): Readonly<Record<string, unknown>> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : null;
}

export function pipelineRunnerProviderSessions(state: unknown): string[] {
  const found = new Set<string>();
  const add = (sessionId: unknown): void => {
    if (typeof sessionId === 'string' && SESSION_ID.test(sessionId))
      found.add(sessionId);
  };
  const visit = (value: unknown, depth: number): void => {
    if (depth > 64) return;
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1);
      return;
    }
    const fields = record(value);
    if (fields === null) return;
    add(record(fields.outputs)?.session_id);
    add(record(fields.agent_recovery)?.session_id);
    for (const child of Object.values(fields)) visit(child, depth + 1);
  };
  visit(state, 0);
  return [...found];
}

export function pipelineRunnerChildExecutions(state: unknown): string[] {
  const found = new Set<string>();
  const visit = (value: unknown, depth: number): void => {
    if (depth > 64) return;
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1);
      return;
    }
    const fields = record(value);
    if (fields === null) return;
    const childId = fields.child_execution_id;
    if (typeof childId === 'string' && EXECUTION_ID.test(childId))
      found.add(childId);
    for (const child of Object.values(fields)) visit(child, depth + 1);
  };
  visit(state, 0);
  return [...found];
}

function errorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object' || !('code' in error))
    return undefined;
  const { code } = error;
  return typeof code === 'string' ? code : undefined;
}

async function kindOf(target: string): Promise<'file' | 'dir' | null> {
  try {
    const stats = await stat(target);
    return stats.isDirectory() ? 'dir' : stats.isFile() ? 'file' : null;
  } catch {
    return null;
  }
}

async function names(folder: string): Promise<string[]> {
  try {
    return (await readdir(folder)).sort();
  } catch {
    return [];
  }
}

async function copyKeeping(from: string, to: string): Promise<void> {
  await mkdir(path.dirname(to), { recursive: true });
  await cp(from, to, {
    recursive: true,
    force: false,
    errorOnExist: false,
    verbatimSymlinks: true,
  });
}

async function copyNewFiles(
  from: string,
  to: string,
  made: string[],
): Promise<void> {
  const walk = async (relative: string): Promise<void> => {
    for (const entry of await names(path.join(from, relative))) {
      const member = path.join(relative, entry);
      const kind = await kindOf(path.join(from, member));
      if (kind === 'dir') await walk(member);
      else if (
        kind === 'file' &&
        (await kindOf(path.join(to, member))) === null
      ) {
        const target = path.join(to, member);
        await mkdir(path.dirname(target), { recursive: true });
        try {
          await copyFile(
            path.join(from, member),
            target,
            fsConstants.COPYFILE_EXCL,
          );
        } catch (error) {
          if (errorCode(error) !== 'EEXIST') made.push(target);
          throw error;
        }
        made.push(target);
      }
    }
  };
  await walk('');
}

async function exportClaudeSessions(
  configDir: string,
  sessionIds: readonly string[],
  into: string,
): Promise<void> {
  if (sessionIds.length === 0) return;
  const projects = path.join(configDir, 'projects');
  for (const project of await names(projects)) {
    for (const sessionId of sessionIds)
      for (const member of [`${sessionId}.jsonl`, sessionId]) {
        const from = path.join(projects, project, member);
        if ((await kindOf(from)) !== null)
          await copyKeeping(from, path.join(into, project, member));
      }
  }
}

async function exportCodexSessions(
  codexHome: string,
  sessionIds: readonly string[],
  into: string,
): Promise<void> {
  if (sessionIds.length === 0) return;
  const sessions = path.join(codexHome, 'sessions');
  const suffixes = sessionIds.map((sessionId) => `-${sessionId}.jsonl`);
  let scanned = 0;
  const walk = async (relative: string): Promise<void> => {
    for (const entry of await names(path.join(sessions, relative))) {
      if (scanned >= CODEX_ROLLOUTS_SCANNED_MAX) return;
      const member = path.join(relative, entry);
      const kind = await kindOf(path.join(sessions, member));
      if (kind === 'dir') await walk(member);
      else if (kind === 'file' && entry.endsWith('.jsonl')) {
        scanned += 1;
        if (
          entry.startsWith('rollout-') &&
          suffixes.some((suffix) => entry.endsWith(suffix))
        )
          await copyKeeping(
            path.join(sessions, member),
            path.join(into, member),
          );
      }
    }
  };
  await walk('');
}

interface HandoffTree {
  readonly executions: readonly string[];
  readonly sessions: ReadonlySet<string>;
}

function handoffTreeOf(
  entries: readonly ArchiveEntry[],
  executionId: string,
): HandoffTree | null {
  const stateOf = (id: string): unknown => {
    const statePath = path.join(EXECUTIONS, `${id}.json`);
    const entry = entries.find(
      (candidate) => candidate.path === statePath && candidate.type === 'file',
    );
    if (!entry?.bytes) return undefined;
    try {
      const parsed: unknown = JSON.parse(entry.bytes.toString('utf8'));
      return parsed;
    } catch {
      return undefined;
    }
  };
  const root = stateOf(executionId);
  if (root === undefined) return null;
  const executions = [executionId];
  const sessions = new Set(pipelineRunnerProviderSessions(root));
  const pending = pipelineRunnerChildExecutions(root);
  while (pending.length > 0 && executions.length < HANDOFF_EXECUTIONS_MAX) {
    const childId = pending.shift();
    if (childId === undefined || executions.includes(childId)) continue;
    const state = stateOf(childId);
    if (state === undefined) continue;
    executions.push(childId);
    for (const sessionId of pipelineRunnerProviderSessions(state))
      sessions.add(sessionId);
    pending.push(...pipelineRunnerChildExecutions(state));
  }
  return { executions, sessions };
}

function isHandoffOf(
  entries: readonly ArchiveEntry[],
  executionId: string,
): boolean {
  const tree = handoffTreeOf(entries, executionId);
  if (tree === null) return false;
  const { sessions } = tree;
  const carried = new Set(tree.executions);
  const own = new Set(
    tree.executions.flatMap((id) => [`${id}.json`, `${id}.cancel`]),
  );
  const folders = new Set([
    EXECUTIONS,
    CHILD_TEMP,
    'providers',
    path.join('providers', 'claude'),
    path.join('providers', 'codex'),
    path.join(...CLAUDE_PROJECTS),
    path.join(...CODEX_SESSIONS),
  ]);
  const under = (
    prefix: readonly string[],
    segments: readonly string[],
  ): string[] | null =>
    prefix.every((segment, index) => segments[index] === segment)
      ? segments.slice(prefix.length)
      : null;
  const codexRollout = (name: string): boolean =>
    name.startsWith('rollout-') &&
    [...sessions].some((sessionId) => name.endsWith(`-${sessionId}.jsonl`));
  for (const entry of entries) {
    if (entry.type === 'dir' && folders.has(entry.path)) continue;
    const segments = entry.path.split(path.sep);
    const [top, first, ...rest] = segments;
    if (top === TEMP) continue;
    if (top === EXECUTIONS && first !== undefined) {
      if (rest.length === 0 && own.has(first)) {
        if (entry.type !== 'file') return false;
        continue;
      }
      if (carried.has(first)) continue;
      return false;
    }
    if (
      top === CHILD_TEMP &&
      first !== undefined &&
      first !== executionId &&
      carried.has(first)
    )
      continue;
    const claude = under(CLAUDE_PROJECTS, segments);
    if (claude !== null) {
      const [, member] = claude;
      if (member === undefined) {
        if (entry.type === 'dir') continue;
        return false;
      }
      const sessionId =
        claude.length === 2 &&
        entry.type === 'file' &&
        member.endsWith('.jsonl')
          ? member.slice(0, -'.jsonl'.length)
          : member;
      if (sessions.has(sessionId)) continue;
      return false;
    }
    const codex = under(CODEX_SESSIONS, segments);
    if (codex !== null) {
      const name = codex[codex.length - 1] ?? '';
      if (entry.type === 'dir' || codexRollout(name)) continue;
      return false;
    }
    return false;
  }
  return true;
}

interface Staging {
  readonly archive: WorkerPipelineHandoffArchive;
  readonly chunks: Buffer[];
  received: number;
}

interface Snapshot {
  readonly sha256: string;
  readonly bytes: Buffer;
}

function decodeChunk(chunk: string): Buffer {
  const bytes = Buffer.from(chunk, 'base64');
  if (bytes.byteLength > WORKER_PIPELINE_DATA_CHUNK_MAX_BYTES)
    throw pipelineHandoffRefusedError(
      'A chunk of a workflow run handoff is too large.',
    );
  return bytes;
}

function sameArchive(
  a: WorkerPipelineHandoffArchive,
  b: WorkerPipelineHandoffArchive,
): boolean {
  return a.sha256 === b.sha256 && a.byteSize === b.byteSize;
}

export class PipelineRunnerHandoffStore implements PipelineRunnerHandoffPort {
  readonly #dataRoot: string;
  readonly #providers: PipelineRunnerProviderStores | undefined;
  readonly #runTempRoot: string | undefined;
  readonly #staging = new Map<string, Staging>();
  readonly #launched = new Set<string>();
  readonly #finishing = new Set<string>();
  readonly #imported = new Map<string, WorkerPipelineHandoffArchive>();
  readonly #snapshots = new Map<string, Snapshot>();

  constructor(
    dataRoot: string,
    options: PipelineRunnerHandoffStoreOptions = {},
  ) {
    this.#dataRoot = dataRoot;
    this.#providers = options.providers;
    this.#runTempRoot = options.runTempRoot;
  }

  restoring(executionId: string): boolean {
    return this.#staging.has(executionId) || this.#finishing.has(executionId);
  }

  noteLaunch(executionId: string): void {
    this.#launched.add(executionId);
  }

  get #executionsDir(): string {
    return path.join(this.#dataRoot, PIPELINE_RUNNER_EXECUTIONS_DIR);
  }

  async #scratch<T>(work: (folder: string) => Promise<T>): Promise<T> {
    const folder = path.join(this.#dataRoot, HANDOFFS_DIR, randomUUID());
    await mkdir(folder, { recursive: true, mode: 0o700 });
    try {
      return await work(folder);
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  }

  async exportHandoff(
    params: WorkerPipelineExecutionHandoffExportParams,
  ): Promise<WorkerPipelineExecutionHandoffExportResult> {
    const { executionId } = params;
    let snapshot: Snapshot | undefined;
    let offset = 0;
    if (params.snapshot) {
      snapshot = this.#snapshots.get(executionId);
      if (!snapshot || snapshot.sha256 !== params.snapshot.sha256)
        throw pipelineHandoffSnapshotGoneError();
      offset = params.snapshot.offset;
      if (offset > snapshot.bytes.byteLength)
        throw pipelineHandoffRefusedError(
          "This workflow run's handoff snapshot is shorter than that.",
        );
    } else {
      const bytes = await this.#scratch((folder) =>
        this.#pack(executionId, folder),
      );
      snapshot = { sha256: sha256(bytes), bytes };
      this.#snapshots.set(executionId, snapshot);
    }
    const end = Math.min(
      offset + WORKER_PIPELINE_DATA_CHUNK_MAX_BYTES,
      snapshot.bytes.byteLength,
    );
    return {
      archive: { sha256: snapshot.sha256, byteSize: snapshot.bytes.byteLength },
      offset,
      chunk: snapshot.bytes.subarray(offset, end).toString('base64'),
      complete: end === snapshot.bytes.byteLength,
    };
  }

  #runTempDir(executionId: string): string | null {
    return this.#runTempRoot === undefined
      ? null
      : path.join(this.#runTempRoot, executionId);
  }

  async #pack(executionId: string, folder: string): Promise<Buffer> {
    const executions = path.join(folder, EXECUTIONS);
    try {
      await exportExecutionHandoff(
        this.#executionsDir,
        executionId,
        executions,
      );
    } catch (error) {
      if (errorCode(error) === 'ENOENT') throw pipelineExecutionNotFoundError();
      throw error;
    }
    const runTemp = this.#runTempDir(executionId);
    if (runTemp !== null && (await kindOf(runTemp)) === 'dir')
      await copyKeeping(runTemp, path.join(folder, TEMP));
    const readState = async (id: string): Promise<unknown> =>
      JSON.parse(await readFile(path.join(executions, `${id}.json`), 'utf8'));
    const root = await readState(executionId);
    const sessions = new Set(pipelineRunnerProviderSessions(root));
    const carried = new Set([executionId]);
    const pending = pipelineRunnerChildExecutions(root);
    while (pending.length > 0) {
      const childId = pending.shift();
      if (childId === undefined || carried.has(childId)) continue;
      if (carried.size >= HANDOFF_EXECUTIONS_MAX)
        throw pipelineHandoffRefusedError(
          'This workflow run started too many child workflows to hand off.',
        );
      try {
        await exportExecutionHandoff(this.#executionsDir, childId, executions);
      } catch (error) {
        if (errorCode(error) === 'ENOENT') continue;
        throw error;
      }
      carried.add(childId);
      const childTemp = this.#runTempDir(childId);
      if (childTemp !== null && (await kindOf(childTemp)) === 'dir')
        await copyKeeping(childTemp, path.join(folder, CHILD_TEMP, childId));
      const state = await readState(childId);
      for (const sessionId of pipelineRunnerProviderSessions(state))
        sessions.add(sessionId);
      pending.push(...pipelineRunnerChildExecutions(state));
    }
    const providers = this.#providers;
    if (providers) {
      await exportClaudeSessions(
        providers.claude,
        [...sessions],
        path.join(folder, ...CLAUDE_PROJECTS),
      );
      await exportCodexSessions(
        providers.codex,
        [...sessions],
        path.join(folder, ...CODEX_SESSIONS),
      );
    }
    return packArchive(folder, HANDOFF_ARCHIVE);
  }

  async importHandoff(
    params: WorkerPipelineExecutionHandoffImportParams,
    context: PipelineRunnerHandoffImportContext = {},
  ): Promise<WorkerPipelineExecutionHandoffImportResult> {
    const { executionId, archive, offset } = params;
    if (this.#finishing.has(executionId) || this.#launched.has(executionId))
      throw pipelineHandoffBusyError();
    const chunk = decodeChunk(params.chunk);
    const imported = this.#imported.get(executionId);
    if (
      imported &&
      sameArchive(imported, archive) &&
      !this.#staging.has(executionId) &&
      offset + chunk.byteLength === archive.byteSize
    )
      return { received: archive.byteSize, complete: true };
    let staging = this.#staging.get(executionId);
    if (offset === 0 && (!staging || !sameArchive(staging.archive, archive))) {
      staging = { archive, chunks: [], received: 0 };
      this.#staging.set(executionId, staging);
    }
    if (!staging || !sameArchive(staging.archive, archive))
      throw pipelineHandoffRefusedError(
        "This workflow run's handoff must be restored from its first chunk.",
      );
    if (
      offset + chunk.byteLength <= staging.received &&
      offset < staging.received
    )
      return { received: staging.received, complete: false };
    if (offset !== staging.received)
      throw pipelineHandoffRefusedError(
        "This workflow run's handoff arrived out of order.",
      );
    if (staging.received + chunk.byteLength > archive.byteSize) {
      this.#staging.delete(executionId);
      throw pipelineHandoffRefusedError(
        "This workflow run's handoff is longer than its archive.",
      );
    }
    staging.chunks.push(chunk);
    staging.received += chunk.byteLength;
    if (staging.received < archive.byteSize)
      return { received: staging.received, complete: false };
    this.#finishing.add(executionId);
    try {
      const bytes = Buffer.concat(staging.chunks, staging.received);
      if (sha256(bytes) !== archive.sha256)
        throw pipelineHandoffRefusedError(
          "This workflow run's handoff does not match its digest.",
        );
      if (this.#launched.has(executionId)) throw pipelineHandoffBusyError();
      const entries = parseArchive(bytes, HANDOFF_ARCHIVE);
      if (!isHandoffOf(entries, executionId))
        throw pipelineHandoffRefusedError(
          'This handoff holds something other than this workflow run.',
        );
      await this.#scratch((folder) =>
        this.#restore(executionId, entries, folder, context),
      );
    } finally {
      this.#staging.delete(executionId);
      this.#finishing.delete(executionId);
    }
    this.#imported.set(executionId, archive);
    this.#snapshots.delete(executionId);
    return { received: archive.byteSize, complete: true };
  }

  async #restore(
    executionId: string,
    entries: readonly ArchiveEntry[],
    folder: string,
    { leaseHeld }: PipelineRunnerHandoffImportContext,
  ): Promise<void> {
    const ended = (): boolean => leaseHeld?.() === false;
    const lapsed = (): Error =>
      pipelineHandoffRefusedError("This runner's lease has ended.");
    const made: string[] = [];
    try {
      await unpackArchive(entries, folder);
      const runTemp = this.#runTempDir(executionId);
      const temp = path.join(folder, TEMP);
      if (runTemp !== null && (await kindOf(temp)) === 'dir') {
        if (ended()) throw lapsed();
        if ((await kindOf(runTemp)) === null) made.push(runTemp);
        await copyKeeping(temp, runTemp);
      }
      const tree = handoffTreeOf(entries, executionId);
      const children = tree?.executions.slice(1) ?? [];
      for (const childId of children) {
        const childTemp = this.#runTempDir(childId);
        const carriedTemp = path.join(folder, CHILD_TEMP, childId);
        if (childTemp !== null && (await kindOf(carriedTemp)) === 'dir') {
          if (ended()) throw lapsed();
          if ((await kindOf(childTemp)) === null) made.push(childTemp);
          await copyKeeping(carriedTemp, childTemp);
        }
      }
      for (const id of [...children.reverse(), executionId]) {
        const restored = await restoreExecutionHandoff(
          path.join(folder, EXECUTIONS),
          this.#executionsDir,
          id,
          leaseHeld ? { leaseHeld } : {},
        );
        if (restored === 'installed') {
          const store = executionStoreEntries(id, this.#executionsDir);
          made.push(store.state, store.cancellation, store.directory);
        }
      }
      const providers = this.#providers;
      if (providers) {
        for (const [from, to] of [
          [CLAUDE_PROJECTS, path.join(providers.claude, 'projects')],
          [CODEX_SESSIONS, path.join(providers.codex, 'sessions')],
        ] as const) {
          if (ended()) throw lapsed();
          await copyNewFiles(path.join(folder, ...from), to, made);
        }
      }
      if (ended()) throw lapsed();
    } catch (error) {
      await Promise.all(
        made.map((target) => rm(target, { recursive: true, force: true })),
      );
      if (error instanceof CanopyOperationError) throw error;
      if (isExecutionStateWriteRefusal(error, 'owner_fenced'))
        throw pipelineHandoffRefusedError(
          "This runner's lease has ended.",
          error,
        );
      throw pipelineHandoffRefusedError(
        'This workflow run could not be restored.',
        error,
      );
    }
  }
}
