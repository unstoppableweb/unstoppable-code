import { randomUUID } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { lstat, mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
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

/*
 * The single writer of the Claude CLI and Codex app-server PID files
 * (`claude_process_pids`, `codex_app_server_pids`; CAN-9909), in the
 * core-daemon process. Each file holds one slice per owner: Electron main's
 * CLIs and app-servers, and the daemon agent host's. An owner reads and
 * replaces only its own slice, so one owner's reap can never kill or erase
 * the other's live processes. A version 1 file, which only Electron main
 * wrote, reads as Electron main's slice.
 */

export type ProcessPidRegistry = 'claude_cli' | 'codex_app_server';
export type ProcessPidOwner = 'electron_main' | 'daemon_agent_host';

/** The files under the data root, named as Electron main named them. */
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

export interface ProcessPidFiles {
  read<R extends ProcessPidRegistry>(
    registry: R,
    owner: ProcessPidOwner,
  ): Promise<ProcessPidSlice<R>>;
  /**
   * The same read, synchronously: the agent worker sends its slice in the
   * reap request it posts as the host launches.
   */
  readNow<R extends ProcessPidRegistry>(
    registry: R,
    owner: ProcessPidOwner,
  ): ProcessPidSlice<R>;
  /** Replaces `owner`'s slice and returns its record time. */
  replace<R extends ProcessPidRegistry>(
    registry: R,
    owner: ProcessPidOwner,
    entries: Entries<R>,
  ): Promise<number>;
}

export interface ProcessPidFilesOptions {
  readonly dataRoot: string;
  /** The compiled rows by default; the writes refuse unless they name the daemon. */
  readonly ownership?: readonly StorageOwnershipRow[];
  /** The host operating system, for Windows rename retries. */
  readonly platform: string | null;
  readonly now?: () => number;
  /** The rename the replace uses; `node:fs` by default, injected by tests. */
  readonly rename?: (from: string, to: string) => Promise<void>;
  /** The Windows retry backoff; `setTimeout` by default. */
  readonly sleep?: (ms: number) => Promise<void>;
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

/** Valid entries only, bounded as the registries bound their sweep. */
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

const entriesKey = (registry: ProcessPidRegistry): 'processes' | 'pids' =>
  registry === 'claude_cli' ? 'processes' : 'pids';

interface StoredSlice {
  readonly entries: readonly unknown[];
  readonly recordedAtMs: number | null;
}

type StoredFile = Partial<Record<ProcessPidOwner, StoredSlice>>;

function parseFile(
  registry: ProcessPidRegistry,
  text: string,
  mtimeMs: number | null,
): StoredFile {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return {};
  }
  if (!isRecord(parsed)) return {};
  const key = entriesKey(registry);
  // Version 1: Electron main's own file, before the daemon owned it.
  if (parsed.version === 1 || parsed.version === undefined)
    return {
      electron_main: {
        entries: parseEntries(registry, parsed[key]),
        recordedAtMs: mtimeMs,
      },
    };
  if (parsed.version !== 2 || !isRecord(parsed.owners)) return {};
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
  const path = (registry: ProcessPidRegistry): string =>
    join(options.dataRoot, PROCESS_PID_FILE_NAMES[registry]);

  const load = async (registry: ProcessPidRegistry): Promise<StoredFile> => {
    const file = path(registry);
    try {
      const info = await lstat(file);
      if (!info.isFile()) return {};
      return parseFile(registry, await readFile(file, 'utf8'), info.mtimeMs);
    } catch {
      return {};
    }
  };

  // Writes to one file run one at a time, so a slice replace never loses
  // the other owner's concurrent replace.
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

  const store = async (
    registry: ProcessPidRegistry,
    file: StoredFile,
  ): Promise<void> => {
    const target = path(registry);
    try {
      const existing = await lstat(target);
      if (!existing.isFile())
        throw new Error('Refusing to replace a PID file that is not a file.');
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') throw error;
    }
    const key = entriesKey(registry);
    const owners: Record<string, unknown> = {};
    for (const owner of OWNERS) {
      const slice = file[owner];
      if (slice)
        owners[owner] = {
          recordedAtMs: slice.recordedAtMs,
          [key]: slice.entries,
        };
    }
    await mkdir(options.dataRoot, { recursive: true });
    const temp = join(
      options.dataRoot,
      `.${PROCESS_PID_FILE_NAMES[registry]}.${randomUUID()}.tmp`,
    );
    try {
      await writeFile(temp, JSON.stringify({ version: 2, owners }, null, 2), {
        encoding: 'utf8',
        mode: 0o600,
      });
      await renameReplacing(temp, target, {
        platform: options.platform,
        ...(options.rename && { rename: options.rename }),
        ...(options.sleep && { sleep: options.sleep }),
      });
    } catch (error) {
      await unlink(temp).catch(() => undefined);
      throw error;
    }
  };

  const loadNow = (registry: ProcessPidRegistry): StoredFile => {
    const file = path(registry);
    try {
      const info = lstatSync(file);
      if (!info.isFile()) return {};
      return parseFile(registry, readFileSync(file, 'utf8'), info.mtimeMs);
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
        const file = await load(registry);
        const recordedAtMs = now();
        file[owner] = {
          entries: parseEntries(registry, entries),
          recordedAtMs,
        };
        await store(registry, file);
        return recordedAtMs;
      }),
  };
}

/** The operations the module serves, for the daemon's composition. */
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

/**
 * `core.agent.processPids.{list,replace}` for the launching desktop's proven
 * peer, always on Electron main's slice: the caller cannot name an owner.
 */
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
