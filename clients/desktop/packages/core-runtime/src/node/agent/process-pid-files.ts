import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  copyFileSync,
  constants as fsConstants,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  CORE_AGENT_PROCESS_PIDS_INSTRUCTION_DEFINITIONS,
  CORE_AGENT_PROCESS_PIDS_MAX,
  CORE_AGENT_PROCESS_PIDS_QUERY_DEFINITIONS,
  CoreAgentClaudeProcessRecordSchema,
  type CoreAgentClaudeProcessRecord,
  type CoreAgentProcessPidsListResult,
} from '@canopy/protocol/canopy-core';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import { CanopyOperationError } from '../../runtime/errors';
import { isDesktopPeerCaller } from '../../runtime/dispatch-tag-scope';
import {
  assertStorageWriteAllowed,
  STORAGE_OWNERSHIP,
  type StorageOwnershipRow,
} from '../../storage';
import { renameReplacing } from '../rename-replacing';

export type ProcessPidRegistry = 'claude_cli' | 'codex_app_server';
export type ProcessPidOwner = 'electron_main' | 'daemon_agent_host';

export const PROCESS_PID_FILE_NAMES: Readonly<
  Record<ProcessPidRegistry, string>
> = Object.freeze({
  claude_cli: 'claude-process-pids.json',
  codex_app_server: 'codex-app-server-pids.json',
});

const OWNERS: readonly ProcessPidOwner[] = [
  'electron_main',
  'daemon_agent_host',
];

export interface ClaudeProcessSlice {
  readonly processes: readonly CoreAgentClaudeProcessRecord[];
  readonly recordedAtMs: number | null;
}

export interface AppServerPidSlice {
  readonly pids: readonly number[];
  readonly recordedAtMs: number | null;
}

export type ProcessPidSlice<R extends ProcessPidRegistry> =
  R extends 'claude_cli' ? ClaudeProcessSlice : AppServerPidSlice;

type Entries<R extends ProcessPidRegistry> = R extends 'claude_cli'
  ? readonly CoreAgentClaudeProcessRecord[]
  : readonly number[];

export interface AgentProcessUse {
  readonly workspaceId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly folder: string | null;
}

export interface AgentProcessRecord {
  readonly pid: number;
  readonly startedAtMs: number;
  readonly executable: string;
  readonly observedExecutable?: string;
  readonly startIdentity?: string;
  readonly group: boolean;
  readonly helper?: true;
  readonly uses: readonly AgentProcessUse[];
  readonly recordedBy: {
    readonly pid: number;
    readonly startIdentity: string | null;
    readonly epoch: string;
  };
}

export type AgentProcessRecordsRead =
  | {
      readonly state: 'read';
      readonly records: readonly AgentProcessRecord[];
      readonly damagedEntries?: number;
    }
  | { readonly state: 'damaged' | 'unreadable'; readonly reason: string };

export class ProcessPidFileError extends Error {
  override readonly name = 'ProcessPidFileError';
  declare readonly cause?: unknown;
  constructor(
    readonly registry: ProcessPidRegistry,
    reason: string,
    options?: { readonly cause?: unknown },
  ) {
    super(`${PROCESS_PID_FILE_NAMES[registry]}: ${reason}`);
    if (options && 'cause' in options) this.cause = options.cause;
  }
}

export interface AgentChildProcess extends Pick<
  ChildProcess,
  'pid' | 'spawnfile' | 'exitCode' | 'signalCode'
> {
  kill(signal?: NodeJS.Signals): boolean;
  once(event: 'exit', listener: () => void): unknown;
}

export interface AgentHostProcesses {
  turn<T>(
    scope: Omit<AgentProcessUse, 'folder'> & { readonly turnRunId?: string },
    run: () => Promise<T>,
  ): Promise<T>;
  helper<T>(run: () => Promise<T>): Promise<T>;
  usesCodex(folder: string | null): void;
  started(
    registry: ProcessPidRegistry,
    child: AgentChildProcess,
    folder?: string,
  ): boolean;
}

export interface ProcessPidFiles {
  readRecords(registry: ProcessPidRegistry): AgentProcessRecordsRead;
  updateRecords(
    registry: ProcessPidRegistry,
    change: (
      records: readonly AgentProcessRecord[],
    ) => readonly AgentProcessRecord[],
  ): void;
  setAside(registry: ProcessPidRegistry): void;
  whenSetAside(listener: (registry: ProcessPidRegistry) => void): () => void;
  read<R extends ProcessPidRegistry>(
    registry: R,
    owner: ProcessPidOwner,
  ): Promise<ProcessPidSlice<R>>;
  readNow<R extends ProcessPidRegistry>(
    registry: R,
    owner: ProcessPidOwner,
  ): ProcessPidSlice<R>;
  replace<R extends ProcessPidRegistry>(
    registry: R,
    owner: ProcessPidOwner,
    entries: Entries<R>,
  ): Promise<number>;
}

export interface ProcessPidFilesOptions {
  readonly dataRoot: string;
  readonly ownership?: readonly StorageOwnershipRow[];
  readonly platform: string | null;
  readonly now?: () => number;
  readonly rename?: (from: string, to: string) => Promise<void>;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly onSetAside?: (
    registry: ProcessPidRegistry,
    keptAs: string,
    droppedEntries?: number,
  ) => void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPid(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value > 0 &&
    value <= 2 ** 32 - 1
  );
}

function errorCode(error: unknown): string | undefined {
  return isRecord(error) && typeof error.code === 'string'
    ? error.code
    : undefined;
}

function isText(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function parseUse(value: unknown): AgentProcessUse | null {
  if (!isRecord(value)) return null;
  const { workspaceId, worktreeId, chatId, folder } = value;
  return isText(workspaceId) &&
    isText(worktreeId) &&
    isText(chatId) &&
    (folder === null || isText(folder))
    ? { workspaceId, worktreeId, chatId, folder }
    : null;
}

function parseRecord(value: unknown): AgentProcessRecord | null {
  if (!isRecord(value)) return null;
  const { pid, startedAtMs, executable, group, uses, helper } = value;
  const { observedExecutable, startIdentity, recordedBy } = value;
  if (
    !isRecord(recordedBy) ||
    !isPid(pid) ||
    pid < 2 ||
    typeof startedAtMs !== 'number' ||
    !Number.isFinite(startedAtMs) ||
    !isText(executable) ||
    typeof group !== 'boolean' ||
    !Array.isArray(uses) ||
    (helper !== undefined && helper !== true) ||
    (observedExecutable !== undefined && !isText(observedExecutable)) ||
    (startIdentity !== undefined && !isText(startIdentity)) ||
    !isPid(recordedBy.pid) ||
    (recordedBy.startIdentity !== null && !isText(recordedBy.startIdentity)) ||
    !isText(recordedBy.epoch)
  )
    return null;
  const parsedUses: AgentProcessUse[] = [];
  for (const entry of uses) {
    const use = parseUse(entry);
    if (!use) return null;
    parsedUses.push(use);
  }
  return {
    pid,
    startedAtMs,
    executable,
    ...(observedExecutable !== undefined && { observedExecutable }),
    ...(startIdentity !== undefined && { startIdentity }),
    group,
    ...(helper && { helper }),
    uses: parsedUses,
    recordedBy: {
      pid: recordedBy.pid,
      startIdentity: recordedBy.startIdentity,
      epoch: recordedBy.epoch,
    },
  };
}

function parseRecords(value: unknown): {
  readonly records: readonly AgentProcessRecord[];
  readonly dropped: number;
} | null {
  if (value === undefined) return { records: [], dropped: 0 };
  if (!Array.isArray(value)) return null;
  const records = value.flatMap((entry) => parseRecord(entry) ?? []);
  return { records, dropped: value.length - records.length };
}

function parseEntries<R extends ProcessPidRegistry>(
  registry: R,
  value: unknown,
): Entries<R> {
  if (!Array.isArray(value)) return [];
  const bounded = value.slice(0, CORE_AGENT_PROCESS_PIDS_MAX);
  if (registry === 'claude_cli') {
    const records: CoreAgentClaudeProcessRecord[] = [];
    for (const entry of bounded) {
      const parsed = CoreAgentClaudeProcessRecordSchema.safeParse(entry);
      if (parsed.success) records.push(parsed.data);
    }
    return records as unknown as Entries<R>;
  }
  return bounded.filter(isPid) as unknown as Entries<R>;
}

const SYNC_RENAME_ATTEMPTS = 6;
const SYNC_RENAME_BACKOFF_MS = 10;

const entriesKey = (registry: ProcessPidRegistry): 'processes' | 'pids' =>
  registry === 'claude_cli' ? 'processes' : 'pids';

interface StoredSlice {
  readonly entries: readonly unknown[];
  readonly recordedAtMs: number | null;
  readonly records?: unknown;
}

type StoredFile = Partial<Record<ProcessPidOwner, StoredSlice>>;

function parseFile(
  registry: ProcessPidRegistry,
  text: string,
  mtimeMs: number | null,
): StoredFile | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const key = entriesKey(registry);
  if (parsed.version === 1 || parsed.version === undefined)
    return {
      electron_main: {
        entries: parseEntries(registry, parsed[key]),
        recordedAtMs: mtimeMs,
      },
    };
  if (parsed.version !== 2 || !isRecord(parsed.owners)) return null;
  const file: StoredFile = {};
  for (const owner of OWNERS) {
    const slice = parsed.owners[owner];
    if (!isRecord(slice)) continue;
    file[owner] = {
      entries: parseEntries(registry, slice[key]),
      recordedAtMs:
        typeof slice.recordedAtMs === 'number' &&
        Number.isFinite(slice.recordedAtMs)
          ? slice.recordedAtMs
          : null,
      ...(owner === 'daemon_agent_host' &&
        slice.records !== undefined && { records: slice.records }),
    };
  }
  return file;
}

function guardWrite(
  registry: ProcessPidRegistry,
  rows: readonly StorageOwnershipRow[],
): void {
  if (registry === 'claude_cli')
    assertStorageWriteAllowed('claude_process_pids', 'daemon', rows);
  else assertStorageWriteAllowed('codex_app_server_pids', 'daemon', rows);
}

export function createProcessPidFiles(
  options: ProcessPidFilesOptions,
): ProcessPidFiles {
  const rows = options.ownership ?? STORAGE_OWNERSHIP;
  const now = options.now ?? Date.now;
  const queues = new Map<ProcessPidRegistry, Promise<unknown>>();
  const setAsideListeners = new Set<(registry: ProcessPidRegistry) => void>();
  const path = (registry: ProcessPidRegistry): string =>
    join(options.dataRoot, PROCESS_PID_FILE_NAMES[registry]);

  const load = async (registry: ProcessPidRegistry): Promise<StoredFile> => {
    const file = path(registry);
    try {
      const info = await lstat(file);
      if (!info.isFile()) return {};
      return (
        parseFile(registry, await readFile(file, 'utf8'), info.mtimeMs) ?? {}
      );
    } catch {
      return {};
    }
  };

  const loadStrict = (registry: ProcessPidRegistry): StoredFile | null => {
    const file = path(registry);
    let info;
    try {
      info = lstatSync(file);
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return {};
      throw error;
    }
    if (!info.isFile())
      throw new Error('Refusing to replace a PID file that is not a file.');
    return parseFile(registry, readFileSync(file, 'utf8'), info.mtimeMs);
  };

  const serialize = (
    registry: ProcessPidRegistry,
    file: StoredFile,
  ): string => {
    const key = entriesKey(registry);
    const owners: Record<string, unknown> = {};
    for (const owner of OWNERS) {
      const slice = file[owner];
      if (slice)
        owners[owner] = {
          recordedAtMs: slice.recordedAtMs,
          [key]: slice.entries,
          ...(slice.records !== undefined && { records: slice.records }),
        };
    }
    return JSON.stringify({ version: 2, owners }, null, 2);
  };

  const tempFor = (registry: ProcessPidRegistry): string =>
    join(
      options.dataRoot,
      `.${PROCESS_PID_FILE_NAMES[registry]}.${randomUUID()}.tmp`,
    );
  const writeTemp = (
    registry: ProcessPidRegistry,
    temp: string,
    file: StoredFile,
  ): void =>
    writeFileSync(temp, serialize(registry, file), {
      encoding: 'utf8',
      mode: 0o600,
    });

  const storeNow = (registry: ProcessPidRegistry, file: StoredFile): void => {
    mkdirSync(options.dataRoot, { recursive: true });
    const temp = tempFor(registry);
    try {
      writeTemp(registry, temp, file);
      for (let attempt = 1; ; attempt += 1) {
        try {
          renameSync(temp, path(registry));
          return;
        } catch (error) {
          const code = errorCode(error) ?? '';
          if (
            options.platform !== 'win32' ||
            attempt >= SYNC_RENAME_ATTEMPTS ||
            !['EPERM', 'EBUSY', 'EACCES'].includes(code)
          )
            throw error;
          Atomics.wait(
            new Int32Array(new SharedArrayBuffer(4)),
            0,
            0,
            SYNC_RENAME_BACKOFF_MS * attempt,
          );
        }
      }
    } catch (error) {
      rmSync(temp, { force: true });
      throw error;
    }
  };

  const setAside = (registry: ProcessPidRegistry): void => {
    guardWrite(registry, rows);
    const file = path(registry);
    const keptAs = `${file}.set-aside-${now()}-${randomUUID().slice(0, 8)}`;
    let dropped: number | undefined;
    let readable: StoredFile | null = null;
    try {
      readable = loadStrict(registry);
    } catch {}
    if (readable) {
      const { daemon_agent_host: daemon, ...others } = readable;
      const parsed = parseRecords(daemon?.records);
      if (parsed?.dropped === 0) return;
      dropped = parsed?.dropped;
      copyFileSync(file, keptAs, fsConstants.COPYFILE_EXCL);
      try {
        storeNow(registry, {
          ...others,
          ...(daemon && {
            daemon_agent_host: {
              entries: daemon.entries,
              recordedAtMs: daemon.recordedAtMs,
              ...(parsed &&
                parsed.records.length > 0 && { records: parsed.records }),
            },
          }),
        });
      } catch (error) {
        rmSync(keptAs, { force: true });
        throw error;
      }
    } else renameSync(file, keptAs);
    options.onSetAside?.(registry, keptAs, dropped);
    for (const listener of setAsideListeners) listener(registry);
  };

  const loadForWrite = (registry: ProcessPidRegistry): StoredFile => {
    const file = loadStrict(registry);
    if (file) return file;
    setAside(registry);
    return loadStrict(registry) ?? {};
  };

  const serial = <T>(
    registry: ProcessPidRegistry,
    run: () => Promise<T>,
  ): Promise<T> => {
    const next = (queues.get(registry) ?? Promise.resolve()).then(run, run);
    queues.set(
      registry,
      next.catch(() => undefined),
    );
    return next;
  };

  const loadNow = (registry: ProcessPidRegistry): StoredFile => {
    const file = path(registry);
    try {
      const info = lstatSync(file);
      if (!info.isFile()) return {};
      return (
        parseFile(registry, readFileSync(file, 'utf8'), info.mtimeMs) ?? {}
      );
    } catch {
      return {};
    }
  };

  const sliceOf = <R extends ProcessPidRegistry>(
    registry: R,
    slice: StoredSlice | undefined,
  ): ProcessPidSlice<R> => {
    const entries = slice?.entries ?? [];
    const recordedAtMs = slice?.recordedAtMs ?? null;
    return (
      registry === 'claude_cli'
        ? { processes: entries, recordedAtMs }
        : { pids: entries, recordedAtMs }
    ) as ProcessPidSlice<R>;
  };

  return {
    read: async (registry, owner) =>
      sliceOf(registry, (await load(registry))[owner]),
    readNow: (registry, owner) => sliceOf(registry, loadNow(registry)[owner]),
    replace: (registry, owner, entries) =>
      serial(registry, async () => {
        guardWrite(registry, rows);
        const recordedAtMs = now();
        const temp = tempFor(registry);
        mkdirSync(options.dataRoot, { recursive: true });
        try {
          await renameReplacing(temp, path(registry), {
            platform: options.platform,
            rename: async (from, to) => {
              const file = loadForWrite(registry);
              const records = file[owner]?.records;
              writeTemp(registry, from, {
                ...file,
                [owner]: {
                  entries: parseEntries(registry, entries),
                  recordedAtMs,
                  ...(records !== undefined && { records }),
                },
              });
              if (options.rename) await options.rename(from, to);
              else renameSync(from, to);
            },
            ...(options.sleep && { sleep: options.sleep }),
          });
        } catch (error) {
          rmSync(temp, { force: true });
          throw error;
        }
        return recordedAtMs;
      }),
    readRecords: (registry) => {
      let file: StoredFile | null;
      try {
        file = loadStrict(registry);
      } catch (error) {
        return {
          state: 'unreadable',
          reason: errorCode(error) ?? 'it is not a file',
        };
      }
      const parsed = file && parseRecords(file.daemon_agent_host?.records);
      return parsed
        ? {
            state: 'read',
            records: parsed.records,
            ...(parsed.dropped > 0 && { damagedEntries: parsed.dropped }),
          }
        : { state: 'damaged', reason: 'its contents are not valid' };
    },
    updateRecords: (registry, change) => {
      guardWrite(registry, rows);
      try {
        let file = loadForWrite(registry);
        let parsed = parseRecords(file.daemon_agent_host?.records);
        if (parsed?.dropped !== 0) {
          setAside(registry);
          file = loadForWrite(registry);
          parsed = parseRecords(file.daemon_agent_host?.records);
        }
        const current = parsed?.records ?? [];
        const next = change(current);
        if (next === current) return;
        if (
          next.length > CORE_AGENT_PROCESS_PIDS_MAX &&
          next.length > current.length
        )
          throw new Error('it holds too many records');
        const daemon = file.daemon_agent_host;
        storeNow(registry, {
          ...file,
          daemon_agent_host: {
            entries: daemon?.entries ?? [],
            recordedAtMs: daemon ? daemon.recordedAtMs : now(),
            ...(next.length > 0 && { records: next }),
          },
        });
      } catch (error) {
        throw new ProcessPidFileError(
          registry,
          `the agent process records could not be saved (${errorCode(error) ?? 'unknown'}).`,
          { cause: error },
        );
      }
    },
    setAside,
    whenSetAside: (listener) => {
      setAsideListeners.add(listener);
      return () => void setAsideListeners.delete(listener);
    },
  };
}

export const CORE_AGENT_PROCESS_PIDS_OPERATIONS: readonly string[] = [
  ...Object.keys(CORE_AGENT_PROCESS_PIDS_QUERY_DEFINITIONS),
  ...Object.keys(CORE_AGENT_PROCESS_PIDS_INSTRUCTION_DEFINITIONS),
];

function unavailable(message: string, cause?: unknown): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'unavailable',
      code: 'core.agent.processPids.unavailable',
      message,
      retry: { kind: 'same_request' },
    },
    cause,
  );
}

function refuseUnlessDesktopPeer(
  caller: Parameters<typeof isDesktopPeerCaller>[0],
): void {
  if (!isDesktopPeerCaller(caller))
    throw new CanopyOperationError({
      kind: 'permission_denied',
      message: 'Only the launching desktop reads or replaces its PID records.',
      retry: { kind: 'never' },
    });
}

export function createCoreAgentProcessPidsModule(
  files: ProcessPidFiles,
): RuntimeModule {
  return defineRuntimeModule({
    name: 'core.agent.processPids',
    plane: 'core',
    definitions: {
      queries: CORE_AGENT_PROCESS_PIDS_QUERY_DEFINITIONS,
      instructions: CORE_AGENT_PROCESS_PIDS_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: {
        'core.agent.processPids.list': async (
          params,
          context,
        ): Promise<CoreAgentProcessPidsListResult> => {
          refuseUnlessDesktopPeer(context.caller);
          if (params.registry === 'claude_cli') {
            const slice = await files.read('claude_cli', 'electron_main');
            return {
              registry: 'claude_cli',
              processes: [...slice.processes],
              recordedAtMs: slice.recordedAtMs,
            };
          }
          const slice = await files.read('codex_app_server', 'electron_main');
          return {
            registry: 'codex_app_server',
            pids: [...slice.pids],
            recordedAtMs: slice.recordedAtMs,
          };
        },
      },
      instructions: {
        'core.agent.processPids.replace': async (params, context) => {
          refuseUnlessDesktopPeer(context.caller);
          try {
            const recordedAtMs =
              params.registry === 'claude_cli'
                ? await files.replace(
                    'claude_cli',
                    'electron_main',
                    params.processes,
                  )
                : await files.replace(
                    'codex_app_server',
                    'electron_main',
                    params.pids,
                  );
            return { recordedAtMs };
          } catch (error) {
            throw unavailable('The PID records could not be written.', error);
          }
        },
      },
      streams: {},
    },
  });
}
