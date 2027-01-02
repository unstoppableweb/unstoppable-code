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

const KILL_QUEUE_DEADLINE_MS = PAIRED_READ_DEADLINE_MS - 5_000;
const refused = (message: string): Error =>
  classifyError(new Error(message), 'input.not_accepted');
const notFound = (): Error =>
  classifyError(
    new TerminalServiceError('not_found', 'Terminal not found.'),
    'input.not_accepted',
  );
const expiredSpawn = (): Error =>
  classifyError(
    new Error('This request expired before its shell started.'),
    'external.remote_request_timed_out',
  );
const optionalString = (value: unknown): value is string | undefined =>
  value === undefined || typeof value === 'string';
const ENDED_KEEP_MS = 30_000;
const ENDED_OUTPUT_MAX_BYTES = 4 * 1024 * 1024;
const SPAWN_WAIT_MS = 40_000;
const ENDED_KEEP = 64;
const ISSUED_KEEP = 64;
const LAST_READ_KEEP = 256;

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

const entry = (session: TerminalSession): TerminalTaskEntry => ({
  id: session.id,
  projectId: session.projectId,
  worktreeId: session.worktreeId,
  shellBasename: session.shellBasename,
  createdAt: session.createdAt,
  ...(session.running !== undefined && { running: session.running }),
});

function outputWindow(window: TerminalAttachResponse): {
  replay: Uint8Array;
  seq: number;
} {
  const { replay: held, seq } = window;
  const marked = Buffer.from(held.subarray(0, TRUNCATION_MARKER_BYTES.length));
  const replay = marked.equals(TRUNCATION_MARKER_BYTES)
    ? held.subarray(TRUNCATION_MARKER_BYTES.length)
    : held;
  return { replay, seq };
}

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

const answerFor = (
  terminalId: string,
  fromSeq: number,
  exited: boolean,
): TerminalTaskReadOutputResponse => {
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

export function registerTerminalTaskHandlers(
  runtime: { resolveCaller: DesktopIpcCallerResolver },
  { readWaitMs = 20_000 }: { readWaitMs?: number } = {},
): void {
  const reads = new Map<string, () => void>();
  const served = new Set<string>();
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
  const pruneEnded = (): void => {
    const now = Date.now();
    for (const [key, end] of ended) if (end.expires <= now) dropEnded(key);
  };
  const issued = new WeakMap<TerminalSession, Set<number>>();
  const lastRead = new Map<string, TerminalSession>();
  const giveOut = (positions: Set<number>, seq: number): void => {
    positions.delete(seq);
    positions.add(seq);
    if (positions.size > ISSUED_KEEP)
      positions.delete(positions.values().next().value ?? -1);
  };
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
    release(change.payload.terminalId);
    const key = shellKey(change.payload, change.payload.terminalId);
    if (!served.delete(key)) {
      dropEnded(key);
      return;
    }
    pruneEnded();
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
    for (const old of ended.values()) {
      if (endedBytes <= ENDED_OUTPUT_MAX_BYTES) break;
      endedBytes -= old.replay.length;
      old.replay = new Uint8Array();
    }
  });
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
            { localWindow: false },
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
    const live =
      typeof request.terminalId === 'string' &&
      workerTerminal.get(request.terminalId) !== null;
    pruneEnded();
    const end = live ? undefined : ended.get(shell);
    if (end) {
      const caller = `${runtime.resolveCaller(event).principalId}\0${String(request.terminalId)}`;
      const before = lastRead.get(caller);
      const valid =
        fromSeq === 0 ||
        (end.positions.has(fromSeq) &&
          (before === undefined || before === end.launch));
      const answer = pageAfter(end.replay, end.seq, valid ? fromSeq : -1, true);
      noteRead(caller, end.launch);
      giveOut(end.positions, answer.nextSeq);
      return answer;
    }
    const terminalId = taskShell(request, request.terminalId);
    served.add(shell);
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
      const end = ended.get(shell);
      if (end && end.launch === launch) giveOut(end.positions, answer.nextSeq);
      return answer;
    };
    const daemon = workerTerminal.daemonTerminals?.has(terminalId)
      ? workerTerminal.daemonTerminals
      : undefined;
    if (daemon) hold(event.sender, terminalId);
    const demand = {};
    const nothing: TerminalTaskReadOutputResponse = {
      data: new Uint8Array(),
      nextSeq: fromSeq,
      truncatedBefore: false,
      exited: false,
    };
    const deadline = Date.now() + readWaitMs;
    if (daemon) {
      terminalOutputDemand.noteReplayAsked(demand, terminalId);
      let onClosed = (): void => undefined;
      const closing = new Promise<boolean>((resolve) => {
        onClosed = (): void => resolve(true);
      });
      event.sender.once('destroyed', onClosed);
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
      if (closed) {
        terminalOutputDemand.noteReleased(demand, terminalId);
        return nothing;
      }
      const end = workerTerminal.get(terminalId) ? undefined : ended.get(shell);
      if (end && end.launch === launch) {
        terminalOutputDemand.noteReleased(demand, terminalId);
        const answer = pageAfter(end.replay, end.seq, from, true);
        giveOut(end.positions, answer.nextSeq);
        return guard() ? answer : nothing;
      }
    }
    const waitsForReplay = (answer: TerminalTaskReadOutputResponse): boolean =>
      answer.truncatedBefore &&
      from > 0 &&
      answer.nextSeq <= from &&
      daemon?.holdsReported(terminalId) === false;
    const first = answerFor(terminalId, from, false);
    const ready = issue(waitsForReplay(first) ? nothing : first);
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
        resolve(issue(guard() ? answer : nothing));
      };
      const superseded = (): void => finish(ready);
      const timer = setTimeout(superseded, deadline - Date.now());
      const stopListening = workerTerminal.addEventListener((change) => {
        if (
          (change.type !== 'output' && change.type !== 'exit') ||
          change.payload.terminalId !== terminalId
        )
          return;
        const answer = answerFor(terminalId, from, change.type === 'exit');
        if (change.type === 'exit' || !waitsForReplay(answer)) finish(answer);
      });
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
