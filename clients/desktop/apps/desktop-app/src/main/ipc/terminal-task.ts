import type { IpcMainInvokeEvent } from 'electron';
import { classifyError } from '@canopy/protocol/app-errors/classification';
import { isOwnWorktree } from '@canopy/protocol/remote-control/channels';
import {
  IPC_CHANNELS,
  type TerminalSession,
  type TerminalTaskEntry,
  type TerminalTaskReadOutputResponse,
  type TerminalTaskReadOutputRequest,
  type TerminalTaskResizeRequest,
  type TerminalTaskScope,
  type TerminalTaskSpawnRequest,
  type TerminalTaskTarget,
  type TerminalTaskWriteRequest,
  type TerminalWriteDisposition,
} from '@canopy/desktop-shared/types';
import { REMOTE_DEVICE_PRINCIPAL_PREFIX } from '../canopy-runtime/desktop-ipc-caller';
import { remoteBridgeCommitGuard } from '../remote-control/host/bridge-window';
import { isOneWindowCreateTargetRegistered } from '../remote-control/host/remote-chat-create';
import {
  TerminalServiceError,
  closeTerminal,
  closeTerminalSettled,
  resizeTerminal,
  spawnTerminalForRenderer,
  validateTerminalProfileId,
  writeTerminal,
} from '../services/terminal-service';
import {
  RemoteTerminalBusy,
  TRUNCATION_MARKER_BYTES,
} from '@canopy/core-runtime/node/terminal';
import type { TerminalAttachResponse } from '@canopy/protocol/terminal';
import {
  terminalOutputDemand,
  type TerminalOutputDemandTarget,
} from '../terminal/output-demand';
import { workerTerminal } from '../terminal/worker-terminal';
import { PAIRED_READ_DEADLINE_MS } from '../remote-control/client/paired-invoke-deadlines';
import { validateId } from '../lib/validation';
import type { DesktopIpcCallerResolver } from './file-tree';
import { registerIpcHandler } from './register';

const MAX_READ_BYTES = 64 * 1024;
const TARGET = ['projectId', 'worktreeId', 'terminalId'];
const SPAWN = ['projectId', 'worktreeId', 'selectedRepoId', 'relativeCwd'];

// A close still queued when its controller stops waiting (the paired read
// deadline) must never run: that controller has given the terminal back
// (CAN-9478).
const KILL_QUEUE_DEADLINE_MS = PAIRED_READ_DEADLINE_MS - 5_000;
const refused = (message: string): Error =>
  classifyError(new Error(message), 'input.not_accepted');
// One answer for an unknown terminal and for one this caller may not use,
// so ids can't be probed.
const notFound = (): Error =>
  classifyError(
    new TerminalServiceError('not_found', 'Terminal not found.'),
    'input.not_accepted',
  );
// A spawn its controller stopped waiting for: retryable, not bad input.
const expiredSpawn = (): Error =>
  classifyError(
    new Error('This request expired before its shell started.'),
    'external.remote_request_timed_out',
  );
const optionalString = (value: unknown): value is string | undefined =>
  value === undefined || typeof value === 'string';
/** How long, and how many, ended task shells a read still learns ended. */
const ENDED_KEEP_MS = 30_000;
/**
 * How many bytes of ended shells' last output reads can still page through,
 * all together (CAN-9224). Each keeps its whole replay window, so nothing a
 * read could reach before the end is lost after it; past this, the oldest
 * give up their bytes first.
 */
const ENDED_OUTPUT_MAX_BYTES = 4 * 1024 * 1024;
/**
 * How long a shell may take to start for a paired computer. Its controller
 * waits 60 s from dispatch, and the host's bridge startup, up to 15 s, runs
 * before this handler: what's left, with margin, so a start the controller
 * gave up on never goes on to start a shell nobody knows of.
 */
const SPAWN_WAIT_MS = 40_000;
const ENDED_KEEP = 64;
/** How many of a shell launch's read positions stay valid. */
const ISSUED_KEEP = 64;
/** How many callers' last-read launches a read remembers. */
const LAST_READ_KEEP = 256;

/** Exactly these fields, naming a task's own worktree on this computer. */
function taskRequest(
  request: unknown,
  fields: readonly string[],
): Record<string, unknown> & TerminalTaskScope {
  if (typeof request !== 'object' || request === null)
    throw refused('Not a terminal request for a task on this computer.');
  const record: Record<string, unknown> = { ...request };
  const { projectId, worktreeId } = record;
  if (
    Array.isArray(request) ||
    !Object.keys(record).every((key) => fields.includes(key)) ||
    !isOwnWorktree(record) ||
    typeof projectId !== 'string' ||
    typeof worktreeId !== 'string'
  )
    throw refused('Not a terminal request for a task on this computer.');
  validateId(projectId, 'projectId');
  validateId(worktreeId, 'worktreeId');
  return { ...record, projectId, worktreeId };
}

/**
 * A plain shell in the task's own worktree, in main's own engine or the
 * daemon (CAN-9247): never a Claude, script or one-command terminal, nor one
 * of unknown placement.
 */
function taskShell(scope: TerminalTaskScope, terminalId: unknown): string {
  if (typeof terminalId !== 'string') throw notFound();
  const session = workerTerminal.get(terminalId);
  if (!session || !isTaskShell(session, scope)) throw notFound();
  return terminalId;
}

const isTaskShell = (
  session: TerminalSession,
  scope: TerminalTaskScope,
): boolean =>
  session.projectId === scope.projectId &&
  session.worktreeId === scope.worktreeId &&
  (session.kind ?? 'shell') === 'shell' &&
  session.chatId === undefined &&
  session.sessionKey === undefined &&
  session.initialCommand === undefined &&
  (workerTerminal.inProcess(session.id) ||
    workerTerminal.daemonTerminals?.has(session.id) === true);

/** What another computer sees of a shell: never its cwd or shell path. */
const entry = (session: TerminalSession): TerminalTaskEntry => ({
  id: session.id,
  projectId: session.projectId,
  worktreeId: session.worktreeId,
  shellBasename: session.shellBasename,
  createdAt: session.createdAt,
  ...(session.running !== undefined && { running: session.running }),
});

/** A shell's output its replay window still holds, ending at `seq`. */
function outputWindow(window: TerminalAttachResponse): {
  replay: Uint8Array;
  seq: number;
} {
  const { replay: held, seq } = window;
  // A restored shell's window is led by a marker that isn't its output.
  const marked = Buffer.from(held.subarray(0, TRUNCATION_MARKER_BYTES.length));
  const replay = marked.equals(TRUNCATION_MARKER_BYTES)
    ? held.subarray(TRUNCATION_MARKER_BYTES.length)
    : held;
  return { replay, seq };
}

/**
 * The output past `fromSeq` in a window ending at `seq`, ≤ 64 KiB. A shell
 * that ended reads as ended only once a reply reaches its last byte, so a
 * reader pages through all of it first (CAN-9224).
 */
function pageAfter(
  replay: Uint8Array,
  seq: number,
  fromSeq: number,
  ended: boolean,
): TerminalTaskReadOutputResponse {
  const start = seq - replay.length;
  const truncatedBefore = fromSeq < start || fromSeq > seq;
  const from = truncatedBefore ? start : fromSeq;
  const data = replay.slice(from - start, from - start + MAX_READ_BYTES);
  const nextSeq = from + data.length;
  return { data, nextSeq, truncatedBefore, exited: ended && nextSeq === seq };
}

/** A live shell's output past `fromSeq`, or an end with nothing left. */
const answerFor = (
  terminalId: string,
  fromSeq: number,
  exited: boolean,
): TerminalTaskReadOutputResponse => {
  // A daemon shell's record goes before its exit is announced: while it
  // is, its last window still answers (CAN-9247).
  const window = workerTerminal.get(terminalId)
    ? workerTerminal.replay(terminalId)
    : workerTerminal.endingReplay(terminalId);
  if (!window)
    return {
      data: new Uint8Array(),
      nextSeq: fromSeq,
      truncatedBefore: false,
      exited: true,
    };
  const { replay, seq } = outputWindow(window);
  return pageAfter(replay, seq, fromSeq, exited);
};

/**
 * A task's own shells for another computer's one-window view (CAN-7779),
 * blocked to every remote session until a reviewed capability serves them.
 * Remote-only: the caller is a paired controller's bridge, known from the
 * IPC sender, never from the request; this computer's own windows keep the
 * classic channels. A change commits only while that pairing is authorized
 * (CAN-7872), checked again just before it reaches the shell.
 */
export function registerTerminalTaskHandlers(
  runtime: { resolveCaller: DesktopIpcCallerResolver },
  { readWaitMs = 20_000 }: { readWaitMs?: number } = {},
): void {
  /** Each caller's outstanding read per terminal, answered empty when superseded. */
  const reads = new Map<string, () => void>();
  // A shell's last bytes answer a waiting read before its end does, and its
  // record goes with the end: the shells a read reached, then each one's end
  // until it expires (a later shell may take the id), answer the next read.
  const served = new Set<string>();
  /**
   * Each ended shell's expiry, its last output a read can still page, and
   * its launch with the positions it gave out, which a read is checked by.
   */
  const ended = new Map<
    string,
    {
      expires: number;
      replay: Uint8Array;
      seq: number;
      launch: TerminalSession | null;
      positions: Set<number>;
    }
  >();
  let endedBytes = 0;
  const dropEnded = (key: string): void => {
    endedBytes -= ended.get(key)?.replay.length ?? 0;
    ended.delete(key);
  };
  // Expired ends go whenever a shell ends or a read comes: no timer holds them.
  const pruneEnded = (): void => {
    const now = Date.now();
    for (const [key, end] of ended) if (end.expires <= now) dropEnded(key);
  };
  /** The read positions each shell launch gave out (CAN-9253). */
  const issued = new WeakMap<TerminalSession, Set<number>>();
  /** The launch each caller last read under a terminal id. */
  const lastRead = new Map<string, TerminalSession>();
  /** Gives out a read position as the newest; past 64, the oldest goes. */
  const giveOut = (positions: Set<number>, seq: number): void => {
    positions.delete(seq);
    positions.add(seq);
    if (positions.size > ISSUED_KEEP)
      positions.delete(positions.values().next().value ?? -1);
  };
  /** The launch a caller last read under an id, kept for the last 256. */
  const noteRead = (key: string, launch: TerminalSession | null): void => {
    lastRead.delete(key);
    if (launch) lastRead.set(key, launch);
    if (lastRead.size > LAST_READ_KEEP)
      lastRead.delete(lastRead.keys().next().value ?? '');
  };
  const shellKey = (scope: TerminalTaskScope, terminalId: unknown): string =>
    `${scope.projectId}\0${scope.worktreeId}\0${String(terminalId)}`;
  workerTerminal.addEventListener((change) => {
    if (change.type !== 'exit') return;
    // Nothing more to read from a shell that ended.
    release(change.payload.terminalId);
    const key = shellKey(change.payload, change.payload.terminalId);
    // A launch no read reached leaves nothing, nor an earlier launch's end.
    if (!served.delete(key)) {
      dropEnded(key);
      return;
    }
    pruneEnded();
    // An in-process shell's exit comes before its record goes, a daemon
    // shell's while its last window is still offered (CAN-9247): either way
    // its last output is kept for reads that haven't reached it.
    const { terminalId } = change.payload;
    const window = workerTerminal.get(terminalId)
      ? workerTerminal.replay(terminalId)
      : workerTerminal.endingReplay(terminalId);
    if (!window) {
      dropEnded(key);
      return;
    }
    const launch = workerTerminal.get(terminalId) ?? window.session;
    const { replay, seq } = outputWindow(window);
    dropEnded(key);
    ended.set(key, {
      expires: Date.now() + ENDED_KEEP_MS,
      replay: Uint8Array.from(replay),
      seq,
      launch,
      positions: new Set(launch ? issued.get(launch) : undefined),
    });
    endedBytes += replay.length;
    while (ended.size > ENDED_KEEP) dropEnded(ended.keys().next().value ?? '');
    // Past the byte cap the oldest ends give up their bytes: a read of one
    // still learns it ended, from its end, flagged as a live read would be.
    for (const old of ended.values()) {
      if (endedBytes <= ENDED_OUTPUT_MAX_BYTES) break;
      endedBytes -= old.replay.length;
      old.replay = new Uint8Array();
    }
  });
  /**
   * Each paired bridge's hold on the daemon shells it has read (CAN-9247).
   * The daemon keeps no output past a shell's exit, so main keeps reading a
   * shell a paired computer reads, between its reads too: its last output is
   * then main's to keep for reads after the end. A hold ends when the shell
   * ends or the bridge closes, even after that reader closes the shell,
   * whose last output may still come; one reader's hold never ends
   * another's.
   */
  const holds = new Map<
    IpcMainInvokeEvent['sender'],
    { holder: TerminalOutputDemandTarget; terminals: Set<string> }
  >();
  const hold = (
    sender: IpcMainInvokeEvent['sender'],
    terminalId: string,
  ): void => {
    let held = holds.get(sender);
    if (!held) {
      const entry = {
        holder: { isDestroyed: (): boolean => sender.isDestroyed() },
        terminals: new Set<string>(),
      };
      held = entry;
      holds.set(sender, entry);
      sender.once('destroyed', () => {
        holds.delete(sender);
        for (const id of entry.terminals)
          terminalOutputDemand.noteReleased(entry.holder, id);
      });
    }
    held.terminals.add(terminalId);
    terminalOutputDemand.noteReplayAsked(held.holder, terminalId);
  };
  /** Ends every reader's hold on a shell that ended. */
  const release = (terminalId: string): void => {
    for (const held of holds.values())
      if (held.terminals.delete(terminalId))
        terminalOutputDemand.noteReleased(held.holder, terminalId);
  };
  const pairing = (event: IpcMainInvokeEvent): (() => boolean) => {
    const guard = runtime
      .resolveCaller(event)
      .principalId.startsWith(REMOTE_DEVICE_PRINCIPAL_PREFIX)
      ? remoteBridgeCommitGuard(event.sender)
      : undefined;
    if (!guard?.()) throw refused('Only a paired computer opens these.');
    return guard;
  };
  const commit = (guard: () => boolean): void => {
    if (!guard()) throw refused('This computer is no longer paired.');
  };

  registerIpcHandler<[TerminalTaskSpawnRequest], Promise<TerminalTaskEntry>>(
    IPC_CHANNELS.terminalTaskSpawn,
    async (event, raw) => {
      const guard = pairing(event);
      const deadline = Date.now() + SPAWN_WAIT_MS;
      // Set once the deadline passes: a clock set back can't reopen it.
      let expired = false;
      const startable = (): boolean =>
        guard() && !expired && Date.now() < deadline;
      const request = taskRequest(
        raw,
        SPAWN.concat('terminalProfileId', 'cols', 'rows'),
      );
      const { selectedRepoId, relativeCwd, terminalProfileId, cols, rows } =
        request;
      if (
        typeof cols !== 'number' ||
        typeof rows !== 'number' ||
        !optionalString(selectedRepoId) ||
        !optionalString(relativeCwd)
      )
        throw refused('Not a terminal request for a task on this computer.');
      validateTerminalProfileId(terminalProfileId);
      // Only a task this computer has: an unknown or unreadable worktree or
      // Work Entry gets no shell (CAN-9253). The deadline covers that check
      // and the preparation, which can outlast it, as when a Git repair
      // waits on this computer's user. The call is refused then, and the
      // work goes on without it; a shell it starts just before is closed.
      const spawning = isOneWindowCreateTargetRegistered(request)
        .then((registered) => {
          if (!registered)
            throw refused(
              'Not a terminal request for a task on this computer.',
            );
          return spawnTerminalForRenderer(
            {
              projectId: request.projectId,
              worktreeId: request.worktreeId,
              cols,
              rows,
              ...(selectedRepoId !== undefined && { selectedRepoId }),
              ...(relativeCwd !== undefined && { relativeCwd }),
              ...(terminalProfileId !== undefined && { terminalProfileId }),
            },
            // The bridge's shells stay on main's engine (CAN-5093).
            { localWindow: false },
            // The shell starts only while the pairing still holds, and while
            // the controller still waits for it.
            startable,
          );
        })
        .then((started) => {
          if (expired) closeTerminal({ terminalId: started.id });
          return started;
        });
      let timer: ReturnType<typeof setTimeout> | undefined;
      const expiry = new Promise<null>((resolve) => {
        timer = setTimeout(() => {
          expired = true;
          resolve(null);
        }, deadline - Date.now());
      });
      const session = await Promise.race([spawning, expiry])
        .catch((error: unknown) => {
          commit(guard);
          throw error;
        })
        .finally(() => clearTimeout(timer));
      // A pairing that ended, or a call that expired, while the shell
      // started gets no shell.
      if (session === null || !startable()) {
        if (session) closeTerminal({ terminalId: session.id });
        commit(guard);
        throw expiredSpawn();
      }
      return entry(session);
    },
  );

  registerIpcHandler<[TerminalTaskScope], TerminalTaskEntry[]>(
    IPC_CHANNELS.terminalTaskList,
    (event, raw) => {
      pairing(event);
      const scope = taskRequest(raw, ['projectId', 'worktreeId']);
      return workerTerminal
        .list()
        .filter((session) => isTaskShell(session, scope))
        .map(entry);
    },
  );

  registerIpcHandler<[TerminalTaskWriteRequest], TerminalWriteDisposition>(
    IPC_CHANNELS.terminalTaskWrite,
    (event, raw) => {
      const guard = pairing(event);
      const request = taskRequest(raw, TARGET.concat('data', 'idempotencyKey'));
      const { data, idempotencyKey } = request;
      const terminalId = taskShell(request, request.terminalId);
      if (typeof data !== 'string' || !optionalString(idempotencyKey))
        throw refused('Not a terminal write.');
      commit(guard);
      // A daemon shell's write waits in its queue: the pairing is asked
      // again when it goes. A queue already full answers busy, to retry.
      try {
        return writeTerminal(
          {
            terminalId,
            data,
            ...(idempotencyKey !== undefined && { idempotencyKey }),
          },
          guard,
        );
      } catch (error) {
        if (error instanceof RemoteTerminalBusy)
          throw classifyError(error, 'external.service_unavailable');
        throw error;
      }
    },
  );

  registerIpcHandler<[TerminalTaskResizeRequest], void>(
    IPC_CHANNELS.terminalTaskResize,
    (event, raw) => {
      const guard = pairing(event);
      const request = taskRequest(raw, TARGET.concat('cols', 'rows'));
      const { cols, rows } = request;
      const terminalId = taskShell(request, request.terminalId);
      if (typeof cols !== 'number' || typeof rows !== 'number')
        throw refused('Not a terminal resize.');
      commit(guard);
      // A daemon shell's queue already full answers busy, to retry.
      try {
        resizeTerminal({ terminalId, cols, rows }, guard);
      } catch (error) {
        if (error instanceof RemoteTerminalBusy)
          throw classifyError(error, 'external.service_unavailable');
        throw error;
      }
    },
  );

  registerIpcHandler<[TerminalTaskTarget], Promise<void>>(
    IPC_CHANNELS.terminalTaskKill,
    async (event, raw) => {
      const guard = pairing(event);
      const request = taskRequest(raw, TARGET);
      const terminalId = taskShell(request, request.terminalId);
      commit(guard);
      // The hold stays until the exit: the shell's last output may come
      // before the queued close reaches it. The answer waits for the close
      // itself, so one dropped before it ran brings the tab back there
      // (CAN-9478).
      const deadline = Date.now() + KILL_QUEUE_DEADLINE_MS;
      const sendable = (): boolean => guard() && Date.now() < deadline;
      const outcome = await closeTerminalSettled(
        { terminalId },
        sendable,
      ).catch((error: unknown) => {
        if (error instanceof RemoteTerminalBusy)
          throw classifyError(error, 'external.service_unavailable');
        throw error;
      });
      if (outcome === 'closed') return;
      commit(guard);
      throw classifyError(
        new Error("Couldn't close this terminal."),
        'external.service_unavailable',
      );
    },
  );

  registerIpcHandler<
    [TerminalTaskReadOutputRequest],
    TerminalTaskReadOutputResponse
  >(IPC_CHANNELS.terminalTaskReadOutput, async (event, raw) => {
    const guard = pairing(event);
    const request = taskRequest(raw, TARGET.concat('fromSeq'));
    const { fromSeq } = request;
    if (
      typeof fromSeq !== 'number' ||
      !Number.isSafeInteger(fromSeq) ||
      fromSeq < 0
    )
      throw refused('Not a terminal read.');
    try {
      validateId(request.terminalId, 'terminalId');
    } catch {
      throw refused('Not a terminal read.');
    }
    const shell = shellKey(request, request.terminalId);
    // A restored shell takes its old id: a live one is read, not its end.
    const live =
      typeof request.terminalId === 'string' &&
      workerTerminal.get(request.terminalId) !== null;
    pruneEnded();
    const end = live ? undefined : ended.get(shell);
    if (end) {
      // As for a live shell: a position its launch didn't give out, or from
      // a caller that last read another launch, starts at its first byte.
      const caller = `${runtime.resolveCaller(event).principalId}\0${String(request.terminalId)}`;
      const before = lastRead.get(caller);
      const valid =
        fromSeq === 0 ||
        (end.positions.has(fromSeq) &&
          (before === undefined || before === end.launch));
      const answer = pageAfter(end.replay, end.seq, valid ? fromSeq : -1, true);
      // This caller now reads the ended launch, so its next page continues.
      noteRead(caller, end.launch);
      giveOut(end.positions, answer.nextSeq);
      return answer;
    }
    const terminalId = taskShell(request, request.terminalId);
    served.add(shell);
    // A position belongs to the shell launch that gave it out. One this
    // launch didn't (an earlier shell under the id, or a read before a
    // restart) starts at the window, flagged truncated.
    // A caller that last read another launch under this id holds that
    // launch's position, even when the number matches one this launch gave.
    const key = `${runtime.resolveCaller(event).principalId}\0${terminalId}`;
    const launch = workerTerminal.get(terminalId);
    const positions = (launch && issued.get(launch)) ?? new Set<number>();
    if (launch) issued.set(launch, positions);
    const before = lastRead.get(key);
    const from =
      fromSeq > 0 &&
      (!positions.has(fromSeq) || (before !== undefined && before !== launch))
        ? -1
        : fromSeq;
    noteRead(key, launch);
    const issue = (
      answer: TerminalTaskReadOutputResponse,
    ): TerminalTaskReadOutputResponse => {
      giveOut(positions, answer.nextSeq);
      // A shell that ended while this read waited took its positions with
      // it, so its end also learns this one.
      const end = ended.get(shell);
      if (end && end.launch === launch) giveOut(end.positions, answer.nextSeq);
      return answer;
    };
    // Main holds a daemon shell's bytes only while something wants them
    // (CAN-8072): this read does, from now until it answers.
    const daemon = workerTerminal.daemonTerminals?.has(terminalId)
      ? workerTerminal.daemonTerminals
      : undefined;
    if (daemon) hold(event.sender, terminalId);
    const demand = {};
    // What a read answers once its pairing or its bridge is gone.
    const nothing: TerminalTaskReadOutputResponse = {
      data: new Uint8Array(),
      nextSeq: fromSeq,
      truncatedBefore: false,
      exited: false,
    };
    // The read's deadline counts from here, the daemon's replay included.
    const deadline = Date.now() + readWaitMs;
    if (daemon) {
      terminalOutputDemand.noteReplayAsked(demand, terminalId);
      // A closed bridge or a newer read ends this one at once, not when
      // the replay does (CAN-9226).
      let onClosed = (): void => undefined;
      const closing = new Promise<boolean>((resolve) => {
        onClosed = (): void => resolve(true);
      });
      event.sender.once('destroyed', onClosed);
      // A newer read from the caller replaces this one during the replay
      // too, so two never answer the same page (CAN-9423).
      reads.get(key)?.();
      reads.set(key, onClosed);
      const closed = await Promise.race([
        closing,
        daemon.readReplay(terminalId).then(
          () => false,
          () => false,
        ),
      ]);
      event.sender.removeListener('destroyed', onClosed);
      if (reads.get(key) === onClosed) reads.delete(key);
      // A bridge that closed, or a newer read, during the replay: nothing.
      if (closed) {
        terminalOutputDemand.noteReleased(demand, terminalId);
        return nothing;
      }
      // A shell that ended during the replay is read from its end.
      const end = workerTerminal.get(terminalId) ? undefined : ended.get(shell);
      if (end && end.launch === launch) {
        terminalOutputDemand.noteReleased(demand, terminalId);
        const answer = pageAfter(end.replay, end.seq, from, true);
        giveOut(end.positions, answer.nextSeq);
        return guard() ? answer : nothing;
      }
    }
    // A replay that could not catch up (its attach refused or too slow)
    // is not the shell's window: a position past it waits for it to catch
    // up rather than reading as truncated back to 0 (CAN-9226).
    // A position before the window's start is truncated either way.
    const waitsForReplay = (answer: TerminalTaskReadOutputResponse): boolean =>
      answer.truncatedBefore &&
      from > 0 &&
      answer.nextSeq <= from &&
      daemon?.holdsReported(terminalId) === false;
    const first = answerFor(terminalId, from, false);
    const ready = issue(waitsForReplay(first) ? nothing : first);
    // Wait for output past fromSeq, the shell's end, a newer read from
    // the same caller, the bridge closing or the timeout, whichever first.
    return new Promise<TerminalTaskReadOutputResponse>((resolve) => {
      let settled = false;
      const finish = (answer: TerminalTaskReadOutputResponse): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        stopListening();
        stopProgress();
        event.sender.removeListener('destroyed', superseded);
        if (reads.get(key) === superseded) reads.delete(key);
        if (daemon) terminalOutputDemand.noteReleased(demand, terminalId);
        // A pairing that ended during the replay or the wait gets no output.
        resolve(issue(guard() ? answer : nothing));
      };
      const superseded = (): void => finish(ready);
      const timer = setTimeout(superseded, deadline - Date.now());
      // An in-process shell's exit comes before its record goes, a daemon
      // shell's after: that answers its end with no bytes.
      const stopListening = workerTerminal.addEventListener((change) => {
        if (
          (change.type !== 'output' && change.type !== 'exit') ||
          change.payload.terminalId !== terminalId
        )
          return;
        const answer = answerFor(terminalId, from, change.type === 'exit');
        // Live output during a short replay waits for it, as progress does.
        if (change.type === 'exit' || !waitsForReplay(answer)) finish(answer);
      });
      // Replay a daemon shell's mirror takes emits no output event.
      const stopProgress =
        daemon?.onProgress(terminalId, () => {
          const answer = answerFor(terminalId, from, false);
          if (answer.data.length > 0 && !waitsForReplay(answer)) finish(answer);
        }) ?? ((): void => undefined);
      if (ready.data.length > 0 || ready.truncatedBefore || ready.exited) {
        finish(ready);
        return;
      }
      reads.get(key)?.();
      event.sender.once('destroyed', superseded);
      reads.set(key, superseded);
    });
  });
}
