import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { isSea } from 'node:sea';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  createPlatformEndpointServices,
  hostPlatformArchitecture,
  hostPlatformOperatingSystem,
  hostPlatformServices,
  processStartedAtMs,
  WINDOWS_PROCESS_FILE,
} from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
  type PlatformSupervisionServices,
} from '@canopy/core-runtime';
import {
  PROCESS_PID_FILE_NAMES,
  type AgentChildProcess,
  type AgentHostProcesses,
  type AgentProcessRecord,
  type AgentProcessUse,
  type ProcessPidFiles,
  type ProcessPidRegistry,
} from '@canopy/core-runtime/node/agent/process-pid-files';
import type { DaemonAgentWorktree } from './agent-worktree-closing';
import { daemonOwnedChildAddon } from './companion-paths';

const REGISTRIES: readonly ProcessPidRegistry[] = [
  'claude_cli',
  'codex_app_server',
];

export const UNREADABLE_RECORDS_HOLD_MS = 60_000;
const RETRY_MIN_MS = 1_000;
const RETRY_MAX_MS = 60_000;
const KILL_WAIT_MS = 5_000;
const CLOSING_GRACE_MS = 1_000;
export const CLAUDE_STOP_GRACE_MS = 2_500;
export const DAEMON_WORKTREE_CLOSING_MESSAGE =
  'This worktree is being removed, so no agent can start in it.';
const LEADERLESS_GRACE_MS = 500;
const START_BEFORE_RECORD_MS = 10_000;
const START_AFTER_RECORD_MS = 2_000;
const MAX_REFUSED_RUNS = 4_096;
const IDENTIFY_RETRY_MS: readonly number[] = [1_000, 5_000, 30_000, 120_000];

export class AgentTurnHeldError extends CanopyOperationError {
  constructor(message: string) {
    super({
      kind: 'unavailable',
      code: 'worker.agent.heldByEarlierProcess',
      message,
      retry: { kind: 'same_request' },
    });
  }
}

type Supervision = Pick<
  PlatformSupervisionServices,
  | 'inspectProcess'
  | 'identifyProcess'
  | 'listProcessGroup'
  | 'terminateIdentifiedProcess'
>;

type StopSignal = 'SIGTERM' | 'SIGKILL';

export interface DaemonAgentProcessRecordsOptions {
  readonly files: ProcessPidFiles;
  readonly os?: PlatformOperatingSystem;
  readonly supervision?: Supervision;
  readonly kill?: (target: number, signal: StopSignal | 0) => void;
  readonly now?: () => number;
  readonly log?: (line: string) => void;
  readonly killWaitMs?: number;
  readonly closingGraceMs?: number;
  readonly identifyRetryMs?: readonly number[];
}

export interface DaemonAgentHostProcesses extends AgentHostProcesses {
  ended(): void;
}

export interface AgentTurnPlace {
  readonly scope: Omit<AgentProcessUse, 'folder'>;
  readonly registry: ProcessPidRegistry;
  readonly folder: () => Promise<string | null>;
}

export interface DaemonAgentProcessRecords {
  usesIn(worktree: DaemonAgentWorktree): readonly AgentProcessUse[];
  worksIn(worktree: DaemonAgentWorktree): readonly AgentProcessUse[];
  closeWorktree(worktree: DaemonAgentWorktree): () => void;
  endIn(
    worktree: DaemonAgentWorktree,
    ends: (use: AgentProcessUse) => boolean,
  ): Promise<readonly string[]>;
  check(): Promise<{ cliProcesses: number; appServers: number }>;
  admit(turn: AgentTurnPlace): Promise<void>;
  refuseStarts(turnRunId: string): void;
  mayStillRun(chat: Omit<AgentProcessUse, 'folder'>): boolean;
  host(): DaemonAgentHostProcesses;
  dispose(): Promise<void>;
}

interface RunContext {
  readonly host: Pick<AgentHostProcesses, 'started'>;
  readonly scope: Omit<AgentProcessUse, 'folder'> | null;
  readonly turnRunId?: string;
  readonly uses: AgentProcessUse[];
  codexUse?: AgentProcessUse;
}

const runs = new AsyncLocalStorage<RunContext>();

export function recordClaudeTurnProcess(
  child: AgentChildProcess,
  folder?: string,
): void {
  const run = runs.getStore();
  if (!run) {
    if (child.pid !== undefined)
      process.stderr.write(
        `A Claude process was started outside a turn and is not recorded (PID ${child.pid}). If this background service crashes, the next one can't stop it.\n`,
      );
    return;
  }
  if (run.host.started('claude_cli', child, folder)) return;
  child.kill('SIGKILL');
  throw new Error('The agent process was stopped: it could not be recorded.');
}

const liveEpochs = new Set<string>();

const hasEnded = (child: AgentChildProcess): boolean =>
  child.exitCode !== null || child.signalCode !== null;

const errorCode = (error: unknown): string => {
  const code: unknown = Reflect.get(Object(error), 'code');
  return typeof code === 'string' ? code : 'unknown';
};

function realFolder(folder: string): string {
  try {
    return realpathSync.native(folder);
  } catch {
    return resolve(folder);
  }
}

const folderOf = (folder: string | null | undefined): string | null =>
  folder ? realFolder(folder) : null;

function contains(parent: string, child: string): boolean {
  const prefix = parent.endsWith(sep) ? parent : `${parent}${sep}`;
  return child === parent || child.startsWith(prefix);
}

export function agentUseMatches(
  use: AgentProcessUse,
  turn: AgentProcessUse,
): boolean {
  if (use.workspaceId === turn.workspaceId) {
    if (use.worktreeId === turn.worktreeId) return true;
    if (use.chatId === turn.chatId) return true;
  }
  return (
    use.folder !== null &&
    turn.folder !== null &&
    (contains(use.folder, turn.folder) || contains(turn.folder, use.folder))
  );
}

function agentWorksIn(
  worktree: DaemonAgentWorktree,
  use: Omit<AgentProcessUse, 'chatId'>,
): boolean {
  return (
    (use.workspaceId === worktree.workspaceId &&
      use.worktreeId === worktree.worktreeId) ||
    (worktree.folder !== null &&
      use.folder !== null &&
      contains(worktree.folder, use.folder))
  );
}

const realWorktree = (worktree: DaemonAgentWorktree): DaemonAgentWorktree => ({
  ...worktree,
  folder: folderOf(worktree.folder),
});

export const agentPlacedIn = (
  worktree: DaemonAgentWorktree,
  use: Omit<AgentProcessUse, 'chatId'>,
): boolean =>
  agentWorksIn(realWorktree(worktree), {
    ...use,
    folder: folderOf(use.folder),
  });

function distinctUses(
  uses: readonly AgentProcessUse[],
): readonly AgentProcessUse[] {
  const seen = new Map<string, AgentProcessUse>();
  for (const use of uses)
    seen.set(
      JSON.stringify([use.workspaceId, use.worktreeId, use.chatId, use.folder]),
      use,
    );
  return [...seen.values()];
}

const executablePath = (path: string): string =>
  path.replace(/ \(deleted\)$/, '');

function sameExecutable(record: AgentProcessRecord, found: string): boolean {
  const names = [record.executable, realFolder(record.executable)];
  if (record.observedExecutable)
    names.push(executablePath(record.observedExecutable));
  return names.includes(executablePath(found));
}

function windowsStartedAtMs(identity: string): number | null {
  const at = /^win32:v1:\d+:(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)\d{6}$/.exec(
    identity,
  );
  if (!at) return null;
  const [year = 0, month = 0, day = 0, hour = 0, minute = 0, second = 0] = at
    .slice(1)
    .map(Number);
  return Date.UTC(year, month - 1, day, hour, minute, second);
}

const startedLater = (
  record: AgentProcessRecord,
  startedAtMs: number,
): boolean => startedAtMs > record.startedAtMs + START_AFTER_RECORD_MS;
const startedTooEarly = (
  record: AgentProcessRecord,
  startedAtMs: number,
): boolean => startedAtMs < record.startedAtMs - START_BEFORE_RECORD_MS;

type Holder =
  | { readonly state: 'ours'; readonly processGroupId: number | null }
  | { readonly state: 'absent' | 'reused' }
  | { readonly state: 'unproven'; readonly why: string };

type Verdict =
  | { readonly state: 'gone'; readonly killed: boolean }
  | { readonly state: 'leaderless' }
  | { readonly state: 'theirs' }
  | { readonly state: 'held'; readonly by: Holding; readonly why: string };

type Holding = 'process' | 'daemon' | 'unchecked-daemon';

const GONE: Verdict = { state: 'gone', killed: false };
const held = (by: Holding, why: string): Verdict => ({
  state: 'held',
  by,
  why,
});

function windowsProcessPath(): string {
  if (isSea())
    return join(dirname(realpathSync(process.execPath)), WINDOWS_PROCESS_FILE);
  const arch = hostPlatformArchitecture();
  return arch === 'x64' || arch === 'arm64'
    ? resolve(
        dirname(process.argv[1] ?? ''),
        '../../..',
        '.cache/bin',
        `win32-${arch}`,
        WINDOWS_PROCESS_FILE,
      )
    : '';
}

export function hostSupervision(
  os: PlatformOperatingSystem,
): PlatformSupervisionServices {
  const ownedChildPath = daemonOwnedChildAddon(os);
  return hostPlatformServices(createPlatformEndpointServices(os), {
    ...(os === 'win32' && { windowsProcessPath: windowsProcessPath() }),
    ...(ownedChildPath && { ownedChildPath }),
  }).supervision;
}

const sameRecord = (a: AgentProcessRecord, b: AgentProcessRecord): boolean =>
  a.pid === b.pid &&
  a.startedAtMs === b.startedAtMs &&
  a.recordedBy.epoch === b.recordedBy.epoch;

const keyOf = (
  registry: ProcessPidRegistry,
  { pid, startedAtMs, recordedBy }: AgentProcessRecord,
): string => `${registry}:${pid}:${startedAtMs}:${recordedBy.epoch}`;

const programOf = ({ pid, executable }: AgentProcessRecord): string =>
  `${basename(executable)} (PID ${pid})`;

export function createDaemonAgentProcessRecords(
  options: DaemonAgentProcessRecordsOptions,
): DaemonAgentProcessRecords {
  const { files } = options;
  const os = options.os ?? hostPlatformOperatingSystem();
  const now = options.now ?? Date.now;
  const killWaitMs = options.killWaitMs ?? KILL_WAIT_MS;
  const send = (target: number, signal: StopSignal | 0): void => {
    if (options.kill) options.kill(target, signal);
    else process.kill(target, signal);
  };
  const write = (line: string): void => {
    if (options.log) options.log(line);
    else process.stderr.write(`${line}\n`);
  };
  let services = options.supervision;
  const supervision = (): Supervision => (services ??= hostSupervision(os));

  const heldMessage = (record: AgentProcessRecord, by: Holding): string => {
    const state = by === 'daemon' ? 'is still running' : 'may still be running';
    if (by !== 'process')
      return `The background service from before the restart ${state} (PID ${record.recordedBy.pid}), and its agent process ${programOf(record)} may still be working in this folder. Quit that background service, or wait for it to end, then send your message again.`;
    const which =
      record.recordedBy.epoch === epoch
        ? 'An earlier agent process'
        : 'An agent process from before the restart';
    return `${which} may still be working in this folder: ${programOf(record)}. Quit that process, or wait for it to end, then send your message again.`;
  };

  const epoch = randomUUID();
  liveEpochs.add(epoch);
  const disposal = new AbortController();
  const live = new Map<
    string,
    { registry: ProcessPidRegistry; record: AgentProcessRecord }
  >();
  const killed = new Set<string>();
  const unreadableSince = new Map<ProcessPidRegistry, number>();
  const unsaved = new Set<ProcessPidRegistry>();
  const said = new Map<string, string>();
  const settling = new Map<string, Promise<Verdict>>();

  const say = (subject: string, line: string): void => {
    if (said.get(subject) === line) return;
    said.set(subject, line);
    write(line);
  };

  let self: Promise<string | null> | undefined;
  let selfIdentity: string | null = null;
  const identifySelf = (): Promise<string | null> => {
    if (selfIdentity !== null) return Promise.resolve(selfIdentity);
    return (self ??= supervision()
      .inspectProcess({ pid: process.pid })
      .then(
        (found) => {
          if (found.state === 'running') selfIdentity = found.startIdentity;
          return selfIdentity;
        },
        () => null,
      )
      .finally(() => {
        self = undefined;
      }));
  };

  const amend = (
    registry: ProcessPidRegistry,
    pick: (record: AgentProcessRecord) => boolean,
    change: (record: AgentProcessRecord) => AgentProcessRecord,
  ): void => {
    const mine = [...live].filter(
      ([, entry]) => entry.registry === registry && pick(entry.record),
    );
    files.updateRecords(registry, (records) => {
      const missing = mine
        .map(([, entry]) => entry.record)
        .filter(
          (record) => !records.some((entry) => sameRecord(entry, record)),
        );
      return missing.length > 0 || records.some(pick)
        ? [...records, ...missing].map((record) =>
            pick(record) ? change(record) : record,
          )
        : records;
    });
    for (const [key, entry] of mine)
      live.set(key, { registry, record: change(entry.record) });
  };

  const stopListening = files.whenSetAside((registry) => {
    if (![...live.values()].some((entry) => entry.registry === registry))
      return;
    try {
      amend(
        registry,
        (record) => live.has(keyOf(registry, record)),
        (record) => record,
      );
    } catch (error) {
      unsaved.add(registry);
      say(
        `live:${registry}`,
        `The agent processes that run now could not be recorded again: ${error instanceof Error ? error.message : 'unknown'}`,
      );
    }
  });

  const remove = (
    registry: ProcessPidRegistry,
    record: AgentProcessRecord,
  ): void => {
    try {
      files.updateRecords(registry, (records) =>
        records.some((entry) => sameRecord(entry, record))
          ? records.filter((entry) => !sameRecord(entry, record))
          : records,
      );
    } catch (error) {
      say(
        `remove:${registry}`,
        `A finished agent process could not be removed from its record: ${error instanceof Error ? error.message : 'unknown'}`,
      );
    }
    const key = keyOf(registry, record);
    killed.delete(key);
    said.delete(key);
  };

  const groupIsEmpty = async (
    pid: number,
  ): Promise<{ empty: boolean; members: readonly number[] | null }> => {
    try {
      send(-pid, 0);
    } catch (error) {
      if (errorCode(error) === 'ESRCH') return { empty: true, members: [] };
    }
    const listed = await supervision()
      .listProcessGroup?.({ processGroupId: pid })
      .catch(() => undefined);
    return listed?.state === 'listed'
      ? {
          empty: listed.members.length === 0,
          members: listed.members.map((member) => member.pid),
        }
      : { empty: false, members: null };
  };

  const startedAtOf = (startIdentity: string): Promise<number | null> =>
    os === 'win32'
      ? Promise.resolve(windowsStartedAtMs(startIdentity))
      : processStartedAtMs(startIdentity).catch(() => null);

  const isAnotherStart = async (
    record: AgentProcessRecord,
    startIdentity: string,
  ): Promise<boolean> => {
    if (record.startIdentity) return startIdentity !== record.startIdentity;
    const started = await startedAtOf(startIdentity);
    return started !== null && startedLater(record, started);
  };

  const holderOf = async (record: AgentProcessRecord): Promise<Holder> => {
    const { pid } = record;
    if (os === 'win32') {
      const found = await supervision().inspectProcess({ pid });
      if (found.state === 'absent') return { state: 'absent' };
      if (found.state === 'unverifiable')
        return { state: 'unproven', why: found.reason };
      if (await isAnotherStart(record, found.startIdentity))
        return { state: 'reused' };
      return record.startIdentity
        ? { state: 'ours', processGroupId: null }
        : { state: 'unproven', why: 'its start was never recorded' };
    }
    const found = await supervision().identifyProcess?.({ pid });
    if (!found)
      return { state: 'unproven', why: 'processes cannot be identified here' };
    if (found.state === 'absent') return { state: 'absent' };
    if (found.state === 'unverifiable') {
      const seen = await supervision().inspectProcess({ pid });
      if (seen.state === 'absent') return { state: 'absent' };
      return seen.state === 'running' &&
        (await isAnotherStart(record, seen.startIdentity))
        ? { state: 'reused' }
        : { state: 'unproven', why: found.reason };
    }
    const { processGroupId } = found;
    if (await isAnotherStart(record, found.startIdentity))
      return { state: 'reused' };
    if (record.startIdentity) return { state: 'ours', processGroupId };
    const started = await startedAtOf(found.startIdentity);
    if (started === null)
      return { state: 'unproven', why: 'its start time could not be read' };
    if (startedTooEarly(record, started))
      return { state: 'unproven', why: 'it seems to have started earlier' };
    if (!sameExecutable(record, found.executablePath))
      return { state: 'unproven', why: 'it runs another executable' };
    const again = await supervision().inspectProcess({ pid });
    if (again.state === 'absent') return { state: 'absent' };
    return again.state === 'running' &&
      again.startIdentity === found.startIdentity
      ? { state: 'ours', processGroupId }
      : { state: 'unproven', why: 'it changed while it was checked' };
  };

  const recorderIsGone = async (
    record: AgentProcessRecord,
  ): Promise<
    | { gone: true }
    | { gone: false; by: 'daemon' | 'unchecked-daemon'; why: string }
  > => {
    const { recordedBy } = record;
    if (recordedBy.pid === process.pid)
      return recordedBy.epoch === epoch || !liveEpochs.has(recordedBy.epoch)
        ? { gone: true }
        : {
            gone: false,
            by: 'daemon',
            why: 'another agent worker here started it',
          };
    if (recordedBy.pid < 2) return { gone: true };
    const found = await supervision().inspectProcess({ pid: recordedBy.pid });
    if (found.state === 'absent') return { gone: true };
    if (found.state === 'unverifiable')
      return {
        gone: false,
        by: 'unchecked-daemon',
        why: `the daemon that started it could not be checked: ${found.reason}`,
      };
    if (recordedBy.startIdentity === null) {
      const started = await startedAtOf(found.startIdentity);
      if (started !== null && startedLater(record, started))
        return { gone: true };
      return {
        gone: false,
        by: 'unchecked-daemon',
        why: 'the daemon that started it was never identified and may still run',
      };
    }
    if (recordedBy.startIdentity !== found.startIdentity) return { gone: true };
    return {
      gone: false,
      by: 'daemon',
      why: 'the daemon that started it still runs',
    };
  };

  const waitUntilGone = async (
    record: AgentProcessRecord,
    wholeGroup: boolean,
    waitMs = killWaitMs,
    endsWithDaemon = true,
  ): Promise<boolean> => {
    const deadline = performance.now() + waitMs;
    for (let wait = 20; ; wait = Math.min(wait * 2, 250)) {
      const gone = wholeGroup
        ? (await groupIsEmpty(record.pid)).empty
        : ['absent', 'reused'].includes((await holderOf(record)).state);
      if (gone) return true;
      if (
        (endsWithDaemon && disposal.signal.aborted) ||
        performance.now() >= deadline
      )
        return false;
      await sleep(wait, undefined, { ref: false });
    }
  };

  const stop = async (
    registry: ProcessPidRegistry,
    record: AgentProcessRecord,
    processGroupId: number | null,
  ): Promise<Verdict> => {
    const { pid } = record;
    if (pid === process.pid || pid === process.ppid)
      return held(
        'process',
        'it is this daemon or the process that started it',
      );
    if (os === 'win32') {
      const ended = record.startIdentity
        ? await supervision().terminateIdentifiedProcess?.({
            pid,
            startIdentity: record.startIdentity,
          })
        : undefined;
      switch (ended?.state) {
        case 'terminated':
          return { state: 'gone', killed: true };
        case 'absent':
        case 'not_same':
          return GONE;
        default:
          return held('process', 'it could not be stopped');
      }
    }
    const wholeGroup = record.group && processGroupId === pid;
    const signals: readonly StopSignal[] =
      registry === 'claude_cli' ? ['SIGTERM', 'SIGKILL'] : ['SIGKILL'];
    for (const signal of signals) {
      try {
        send(wholeGroup ? -pid : pid, signal);
      } catch (error) {
        if (errorCode(error) !== 'ESRCH')
          return held(
            'process',
            `it could not be stopped (${errorCode(error)})`,
          );
      }
      if (wholeGroup) killed.add(keyOf(registry, record));
      const gone =
        signal === 'SIGTERM'
          ? await waitUntilGone(record, wholeGroup, CLAUDE_STOP_GRACE_MS, false)
          : await waitUntilGone(record, wholeGroup);
      if (gone) return { state: 'gone', killed: true };
    }
    return held('process', 'it was stopped and has not ended yet');
  };

  const judge = async (
    registry: ProcessPidRegistry,
    record: AgentProcessRecord,
  ): Promise<Verdict> => {
    const recorder = await recorderIsGone(record);
    const holder = await holderOf(record);
    if (!recorder.gone)
      return holder.state === 'absent' || holder.state === 'reused'
        ? { state: 'theirs' }
        : held(recorder.by, recorder.why);
    if (holder.state === 'reused') return GONE;
    if (holder.state === 'unproven') return held('process', holder.why);
    if ([...live.values()].some((entry) => entry.record.pid === record.pid))
      return GONE;
    if (holder.state === 'ours')
      return disposal.signal.aborted
        ? held('process', 'this daemon is stopping')
        : stop(registry, record, holder.processGroupId);
    if (!record.group) return GONE;
    const key = keyOf(registry, record);
    const graceMs = said.has(key) ? 0 : LEADERLESS_GRACE_MS;
    if (await waitUntilGone(record, true, graceMs)) return GONE;
    if (killed.has(key))
      return held('process', 'its tools were stopped and have not ended yet');
    const { empty, members } = await groupIsEmpty(record.pid);
    if (empty) return GONE;
    say(
      key,
      `The agent process ${programOf(record)} is gone, but programs it started still run. They were not stopped, and no turn waits for them: ${members ? `PID ${members.join(', ')}` : 'their PIDs could not be listed'}.`,
    );
    return { state: 'leaderless' };
  };

  const settle = (
    registry: ProcessPidRegistry,
    record: AgentProcessRecord,
  ): Promise<Verdict> => {
    const key = keyOf(registry, record);
    const pending = settling.get(key);
    if (pending) return pending;
    const run = judge(registry, record)
      .catch((error: unknown): Verdict =>
        held('process', `it could not be checked (${errorCode(error)})`),
      )
      .then((verdict) => {
        if (verdict.state === 'gone') {
          remove(registry, record);
          if (verdict.killed)
            write(
              `Stopped the agent process ${programOf(record)}, which was left running.`,
            );
        }
        if (verdict.state === 'held' && !disposal.signal.aborted)
          say(
            key,
            `The agent process ${programOf(record)} was left running: ${verdict.why}.${record.helper ? '' : ' Turns in its chats, worktrees and folders are refused until it is gone.'}`,
          );
        return verdict;
      })
      .finally(() => settling.delete(key));
    settling.set(key, run);
    return run;
  };

  const leftoversOf = (
    registry: ProcessPidRegistry,
  ): readonly AgentProcessRecord[] | 'unreadable' => {
    let read = files.readRecords(registry);
    if (read.state === 'unreadable') {
      const since = unreadableSince.get(registry) ?? now();
      unreadableSince.set(registry, since);
      if (now() - since < UNREADABLE_RECORDS_HOLD_MS) {
        say(
          `file:${registry}`,
          `The agent process record ${PROCESS_PID_FILE_NAMES[registry]} can't be read: ${read.reason}. Agent turns wait up to ${UNREADABLE_RECORDS_HOLD_MS / 1000} seconds for it.`,
        );
        return 'unreadable';
      }
    }
    if (read.state !== 'read' || read.damagedEntries) {
      try {
        files.setAside(registry);
        unreadableSince.delete(registry);
        read = files.readRecords(registry);
      } catch (error) {
        unsaved.add(registry);
        say(
          `file:${registry}`,
          `The agent process record ${PROCESS_PID_FILE_NAMES[registry]} is damaged and can't be read, moved aside or repaired (${errorCode(error)}). Turns that need it are refused until it can be written.`,
        );
      }
    }
    if (read.state !== 'read') return [];
    unreadableSince.delete(registry);
    return read.records.filter((record) => !live.has(keyOf(registry, record)));
  };

  let timer: ReturnType<typeof setTimeout> | undefined;
  let retryMs = RETRY_MIN_MS;
  const scheduleRetry = (): void => {
    if (timer || disposal.signal.aborted) return;
    timer = setTimeout(() => {
      timer = undefined;
      retryMs = Math.min(retryMs * 2, RETRY_MAX_MS);
      void check();
    }, retryMs);
    timer.unref?.();
  };

  let checking: ReturnType<DaemonAgentProcessRecords['check']> | undefined;
  const checkOnce = async (): Promise<{
    cliProcesses: number;
    appServers: number;
  }> => {
    const stopped = { claude_cli: 0, codex_app_server: 0 };
    let left = false;
    await Promise.all(
      REGISTRIES.map(async (registry) => {
        const leftovers = leftoversOf(registry);
        if (leftovers === 'unreadable') {
          left = true;
          return;
        }
        const verdicts = await Promise.all(
          leftovers.map((record) => settle(registry, record)),
        );
        for (const verdict of verdicts)
          if (verdict.state !== 'gone') left = true;
          else if (verdict.killed) stopped[registry] += 1;
      }),
    );
    if (left) scheduleRetry();
    else retryMs = RETRY_MIN_MS;
    return {
      cliProcesses: stopped.claude_cli,
      appServers: stopped.codex_app_server,
    };
  };
  const check: DaemonAgentProcessRecords['check'] = () =>
    disposal.signal.aborted
      ? Promise.resolve({ cliProcesses: 0, appServers: 0 })
      : (checking ??= checkOnce().finally(() => {
          checking = undefined;
        }));

  const requireSavable = (registry: ProcessPidRegistry): void => {
    if (!unsaved.has(registry)) return;
    try {
      files.updateRecords(registry, (records) => [
        ...records,
        ...[...live.values()]
          .filter(
            (entry) =>
              entry.registry === registry &&
              !records.some((record) => sameRecord(record, entry.record)),
          )
          .map((entry) => entry.record),
      ]);
      unsaved.delete(registry);
      said.delete(`file:${registry}`);
      said.delete(`live:${registry}`);
    } catch {
      throw new AgentTurnHeldError(
        `The agent can't start because the file ${PROCESS_PID_FILE_NAMES[registry]} can't be written. Check the permissions of that file and its folder, then send your message again.`,
      );
    }
  };

  const refusedRuns = new Set<string>();
  const refuseStarts: DaemonAgentProcessRecords['refuseStarts'] = (
    turnRunId,
  ) => {
    refusedRuns.add(turnRunId);
    for (const old of refusedRuns)
      if (refusedRuns.size > MAX_REFUSED_RUNS) refusedRuns.delete(old);
  };
  const mayStillRun: DaemonAgentProcessRecords['mayStillRun'] = ({
    workspaceId,
    worktreeId,
    chatId,
  }) =>
    REGISTRIES.some((registry) => {
      const read = files.readRecords(registry);
      return (
        read.state !== 'read' ||
        read.records.some(({ uses }) =>
          uses.some(
            (use) =>
              use.workspaceId === workspaceId &&
              use.worktreeId === worktreeId &&
              use.chatId === chatId,
          ),
        )
      );
    });
  const underway = new Set<RunContext>();
  const closings = new Set<DaemonAgentWorktree>();
  const isClosing = (use: Omit<AgentProcessUse, 'chatId'>): boolean =>
    [...closings].some((worktree) => agentWorksIn(worktree, use));
  const inWorktree = (
    worktree: DaemonAgentWorktree,
  ): {
    key: string;
    registry: ProcessPidRegistry;
    record: AgentProcessRecord;
  }[] =>
    [...live].flatMap(([key, { registry, record }]) =>
      registry === 'claude_cli' &&
      record.uses.some((use) => agentWorksIn(worktree, use))
        ? [{ key, registry, record }]
        : [],
    );
  const closeWorktree: DaemonAgentProcessRecords['closeWorktree'] = (
    worktree,
  ) => {
    const closing = realWorktree(worktree);
    closings.add(closing);
    return () => void closings.delete(closing);
  };
  const endIn: DaemonAgentProcessRecords['endIn'] = async (worktree, ends) => {
    const place = realWorktree(worktree);
    const left = (): ReturnType<typeof inWorktree> =>
      inWorktree(place).filter(({ record }) => record.uses.some(ends));
    const settled = async (
      waitMs: number,
      endsWithDaemon = true,
    ): Promise<boolean> => {
      const deadline = performance.now() + waitMs;
      for (let wait = 20; left().length > 0; wait = Math.min(wait * 2, 250)) {
        if (
          (endsWithDaemon && disposal.signal.aborted) ||
          performance.now() >= deadline
        )
          return false;
        await sleep(wait, undefined, { ref: false });
      }
      return true;
    };
    const alreadyGone = async (
      record: AgentProcessRecord,
    ): Promise<boolean> => {
      const { state } = await holderOf(record);
      if (state === 'reused') return true;
      return record.group
        ? (await groupIsEmpty(record.pid)).empty
        : state === 'absent';
    };
    const signalLeft = async (signal: StopSignal): Promise<void> => {
      await Promise.all(
        left().map(async ({ record }) => {
          if (await alreadyGone(record).catch(() => false)) return;
          try {
            send(record.group ? -record.pid : record.pid, signal);
          } catch (error) {
            if (errorCode(error) !== 'ESRCH')
              write(
                `The agent process ${programOf(record)} could not be stopped (${errorCode(error)}).`,
              );
          }
        }),
      );
    };
    if (await settled(options.closingGraceMs ?? CLOSING_GRACE_MS)) return [];
    if (os === 'win32')
      await Promise.all(
        left().map(({ registry, record }) => stop(registry, record, null)),
      );
    else {
      await signalLeft('SIGTERM');
      if (await settled(CLAUDE_STOP_GRACE_MS, false)) return [];
      await signalLeft('SIGKILL');
    }
    await settled(killWaitMs);
    return left().map(({ record }) => programOf(record));
  };

  const admit = async (turn: AgentTurnPlace): Promise<void> => {
    if (
      closings.size > 0 &&
      isClosing({ ...turn.scope, folder: folderOf(await turn.folder()) })
    )
      throw new AgentTurnHeldError(DAEMON_WORKTREE_CLOSING_MESSAGE);
    const candidates: [ProcessPidRegistry, AgentProcessRecord][] = [];
    for (const registry of REGISTRIES) {
      const leftovers = leftoversOf(registry);
      if (leftovers === 'unreadable') {
        scheduleRetry();
        throw new AgentTurnHeldError(
          `The record of agent processes from before the restart can't be read (${PROCESS_PID_FILE_NAMES[registry]}), so one may still be working in this folder. Send your message again in a minute.`,
        );
      }
      for (const record of leftovers)
        if (!record.helper) candidates.push([registry, record]);
    }
    if (candidates.length > 0) {
      const folder = await turn.folder();
      const place: AgentProcessUse = {
        ...turn.scope,
        folder: folderOf(folder),
      };
      const matching = candidates.filter(([, record]) =>
        record.uses.some((use) => agentUseMatches(use, place)),
      );
      const verdicts = await Promise.all(
        matching.map(([registry, record]) =>
          settle(registry, record).then((verdict) => ({ record, verdict })),
        ),
      );
      for (const { record, verdict } of verdicts)
        if (verdict.state === 'held') {
          scheduleRetry();
          throw new AgentTurnHeldError(heldMessage(record, verdict.by));
        }
    }
    requireSavable(turn.registry);
  };

  const host = (): DaemonAgentHostProcesses => {
    let running = true;
    const mine = new Set<string>();
    const ownRuns = new Set<RunContext>();
    const codexRuns = new Set<RunContext>();
    const appServers = new Set<AgentProcessRecord>();

    const forget = (key: string): void => {
      live.delete(key);
      mine.delete(key);
    };

    const describe = async (
      registry: ProcessPidRegistry,
      record: AgentProcessRecord,
      child: AgentChildProcess,
    ): Promise<boolean> => {
      const { pid } = record;
      const recorder = await identifySelf();
      const identified =
        os === 'win32'
          ? undefined
          : await supervision().identifyProcess?.({ pid });
      const found =
        identified?.state === 'running'
          ? identified
          : await supervision().inspectProcess({ pid });
      if (hasEnded(child)) return true;
      if (found.state !== 'running') return false;
      const observed =
        'executablePath' in found ? found.executablePath : undefined;
      const change = (entry: AgentProcessRecord): AgentProcessRecord => ({
        ...entry,
        startIdentity: found.startIdentity,
        ...(typeof observed === 'string' && { observedExecutable: observed }),
        recordedBy: { ...entry.recordedBy, startIdentity: recorder },
      });
      amend(registry, (entry) => sameRecord(entry, record), change);
      return recorder !== null;
    };

    const identify = async (
      registry: ProcessPidRegistry,
      record: AgentProcessRecord,
      child: AgentChildProcess,
    ): Promise<void> => {
      const waits = options.identifyRetryMs ?? IDENTIFY_RETRY_MS;
      for (let attempt = 0; ; attempt += 1) {
        const known = await describe(registry, record, child).catch(
          () => false,
        );
        const wait = waits[attempt];
        if (known || wait === undefined) return;
        await sleep(wait, undefined, { ref: false });
        if (hasEnded(child) || !running || disposal.signal.aborted) return;
      }
    };

    const release = async (
      registry: ProcessPidRegistry,
      record: AgentProcessRecord,
    ): Promise<void> => {
      const key = keyOf(registry, record);
      appServers.delete(record);
      for (let wait = 20; record.group; wait = Math.min(wait * 2, 1_000)) {
        if ((await groupIsEmpty(record.pid)).empty) break;
        if (!running || disposal.signal.aborted) return;
        await sleep(wait, undefined, { ref: false });
      }
      remove(registry, record);
      forget(key);
    };

    const start = (
      registry: ProcessPidRegistry,
      child: AgentChildProcess,
      folder?: string,
    ): boolean => {
      const { pid } = child;
      if (pid === undefined) return true;
      if (!running) return false;
      const run = runs.getStore();
      if (
        registry !== 'codex_app_server' &&
        run?.turnRunId !== undefined &&
        refusedRuns.has(run.turnRunId)
      ) {
        write(
          `Stopped an agent process (PID ${pid}) that started for a turn core-daemon had already given up on.`,
        );
        return false;
      }
      const helper = run !== undefined && run.scope === null;
      const uses =
        registry === 'codex_app_server'
          ? [...codexRuns].flatMap(({ codexUse }) => codexUse ?? [])
          : run?.scope
            ? [{ ...run.scope, folder: folderOf(folder) }]
            : [];
      if (registry === 'claude_cli' && uses.some(isClosing)) {
        write(
          `Stopped an agent process (PID ${pid}) that started in a worktree while it was being removed.`,
        );
        return false;
      }
      const record: AgentProcessRecord = {
        pid,
        startedAtMs: now(),
        executable: child.spawnfile,
        group: os !== 'win32' && !(helper && registry === 'claude_cli'),
        ...(helper && { helper: true as const }),
        uses: helper ? [] : distinctUses(uses),
        recordedBy: {
          pid: process.pid,
          startIdentity: selfIdentity,
          epoch,
        },
      };
      const key = keyOf(registry, record);
      try {
        files.updateRecords(registry, (records) => [
          ...records.filter((entry) => entry.pid !== pid),
          record,
        ]);
      } catch (error) {
        unsaved.add(registry);
        say(
          `file:${registry}`,
          `An agent process was stopped before it got any work: ${error instanceof Error ? error.message : 'it could not be recorded'}`,
        );
        return false;
      }
      live.set(key, { registry, record });
      mine.add(key);
      if (registry === 'claude_cli') run?.uses.push(...uses);
      if (registry === 'codex_app_server' && !helper) appServers.add(record);
      child.once('exit', () => void release(registry, record));
      void identify(registry, record, child);
      return true;
    };

    const inRun = async <T>(
      scope: RunContext['scope'],
      run: () => Promise<T>,
      turnRunId?: string,
    ): Promise<T> => {
      const store: RunContext = {
        host: { started: start },
        scope,
        uses: [],
        ...(turnRunId !== undefined && { turnRunId }),
      };
      ownRuns.add(store);
      underway.add(store);
      try {
        return await runs.run(store, run);
      } finally {
        codexRuns.delete(store);
        ownRuns.delete(store);
        underway.delete(store);
      }
    };

    return {
      turn: ({ workspaceId, worktreeId, chatId, turnRunId }, run) =>
        inRun({ workspaceId, worktreeId, chatId }, run, turnRunId),
      helper: (run) => inRun(null, run),
      started: start,
      usesCodex: (folder) => {
        const run = runs.getStore();
        if (!run?.scope) return;
        const use: AgentProcessUse = {
          workspaceId: run.scope.workspaceId,
          worktreeId: run.scope.worktreeId,
          chatId: run.scope.chatId,
          folder: folderOf(folder),
        };
        if (isClosing(use))
          throw new AgentTurnHeldError(DAEMON_WORKTREE_CLOSING_MESSAGE);
        if (appServers.size > 0) {
          try {
            amend(
              'codex_app_server',
              (entry) =>
                [...appServers].some((record) => sameRecord(entry, record)),
              (entry) => ({
                ...entry,
                uses: distinctUses([...entry.uses, use]),
              }),
            );
          } catch (error) {
            unsaved.add('codex_app_server');
            throw error;
          }
        }
        run.codexUse = use;
        codexRuns.add(run);
      },
      ended: () => {
        if (!running) return;
        running = false;
        for (const key of [...mine]) forget(key);
        for (const run of ownRuns) underway.delete(run);
        appServers.clear();
        void (checking ? checking.then(() => check()) : check());
      },
    };
  };

  return {
    usesIn: (worktree) =>
      inWorktree(realWorktree(worktree)).flatMap(({ record }) => record.uses),
    worksIn: (worktree) => {
      const place = realWorktree(worktree);
      return [...underway]
        .flatMap(({ uses, codexUse }) => [
          ...uses,
          ...(codexUse ? [codexUse] : []),
        ])
        .filter((use) => agentWorksIn(place, use));
    },
    closeWorktree,
    endIn,
    check,
    admit,
    refuseStarts,
    mayStillRun,
    host,
    dispose: async () => {
      disposal.abort();
      stopListening();
      if (timer) clearTimeout(timer);
      timer = undefined;
      await Promise.all([checking, ...settling.values()]);
      liveEpochs.delete(epoch);
    },
  };
}
