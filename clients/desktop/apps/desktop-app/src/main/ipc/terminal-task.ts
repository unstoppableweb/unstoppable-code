import type { IpcMainInvokeEvent } from 'electron';
import { classifyError } from '@canopy/protocol/app-errors/classification';
import { isOwnWorktree } from '@canopy/protocol/remote-control/channels';
import {
  IPC_CHANNELS,
  type TerminalSession,
  type TerminalTaskEntry,
  type TerminalTaskReadOutputResponse,
  type TerminalTaskScope,
  type TerminalWriteDisposition,
} from '@canopy/desktop-shared/types';
import { REMOTE_DEVICE_PRINCIPAL_PREFIX } from '../canopy-runtime/desktop-ipc-caller';
import { remoteBridgeCommitGuard } from '../remote-control/host/bridge-window';
import {
  TerminalServiceError,
  closeTerminal,
  resizeTerminal,
  spawnTerminalForRenderer,
  validateTerminalProfileId,
  writeTerminal,
} from '../services/terminal-service';
import { TRUNCATION_MARKER_BYTES } from '@canopy/core-runtime/node/terminal';
import { workerTerminal } from '../terminal/worker-terminal';
import { validateId } from '../lib/validation';
import type { DesktopIpcCallerResolver } from './file-tree';
import { registerIpcHandler } from './register';

const MAX_READ_BYTES = 64 * 1024;
const TARGET = ['projectId', 'worktreeId', 'terminalId'];
const SPAWN = ['projectId', 'worktreeId', 'selectedRepoId', 'relativeCwd'];

const refused = (message: string): Error =>
  classifyError(new Error(message), 'input.not_accepted');
// One answer for an unknown terminal and for one this caller may not use,
// so ids can't be probed.
const notFound = (): Error =>
  classifyError(
    new TerminalServiceError('not_found', 'Terminal not found.'),
    'input.not_accepted',
  );
const optionalString = (value: unknown): value is string | undefined =>
  value === undefined || typeof value === 'string';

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
 * A plain shell in the task's own worktree that main runs: never a Claude,
 * script or one-command terminal, nor a daemon terminal main doesn't read.
 */
function taskShell(scope: TerminalTaskScope, terminalId: unknown): string {
  if (typeof terminalId !== 'string') throw notFound();
  const session = workerTerminal.get(terminalId);
  if (
    !session ||
    workerTerminal.daemonTerminals?.has(terminalId) === true ||
    !isTaskShell(session, scope)
  )
    throw notFound();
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
  session.initialCommand === undefined;

/** What another computer sees of a shell: never its cwd or shell path. */
const entry = (session: TerminalSession): TerminalTaskEntry => ({
  id: session.id,
  projectId: session.projectId,
  worktreeId: session.worktreeId,
  shellBasename: session.shellBasename,
  createdAt: session.createdAt,
  ...(session.running !== undefined && { running: session.running }),
});

/** The output past `fromSeq` the replay window still holds, ≤ 64 KiB. */
function outputAfter(
  terminalId: string,
  fromSeq: number,
  exited: boolean,
): TerminalTaskReadOutputResponse {
  const { replay: held, seq } = workerTerminal.replay(terminalId);
  // A restored shell's window is led by a marker that isn't its output.
  const marked = Buffer.from(held.subarray(0, TRUNCATION_MARKER_BYTES.length));
  const replay = marked.equals(TRUNCATION_MARKER_BYTES)
    ? held.subarray(TRUNCATION_MARKER_BYTES.length)
    : held;
  const start = seq - replay.length;
  const truncatedBefore = fromSeq < start || fromSeq > seq;
  const from = truncatedBefore ? start : fromSeq;
  const data = replay.slice(from - start, from - start + MAX_READ_BYTES);
  return { data, nextSeq: from + data.length, truncatedBefore, exited };
}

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

  registerIpcHandler<[unknown], Promise<TerminalTaskEntry>>(
    IPC_CHANNELS.terminalTaskSpawn,
    async (event, raw) => {
      const guard = pairing(event);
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
      const session = await spawnTerminalForRenderer(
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
      );
      // A pairing that ended while the shell started gets no shell.
      if (!guard()) {
        closeTerminal({ terminalId: session.id });
        commit(guard);
      }
      return entry(session);
    },
  );

  registerIpcHandler<[unknown], TerminalTaskEntry[]>(
    IPC_CHANNELS.terminalTaskList,
    (event, raw) => {
      pairing(event);
      const scope = taskRequest(raw, ['projectId', 'worktreeId']);
      return workerTerminal
        .list()
        .filter(
          (session) =>
            workerTerminal.daemonTerminals?.has(session.id) !== true &&
            isTaskShell(session, scope),
        )
        .map(entry);
    },
  );

  registerIpcHandler<[unknown], TerminalWriteDisposition>(
    IPC_CHANNELS.terminalTaskWrite,
    (event, raw) => {
      const guard = pairing(event);
      const request = taskRequest(raw, TARGET.concat('data', 'idempotencyKey'));
      const { data, idempotencyKey } = request;
      const terminalId = taskShell(request, request.terminalId);
      if (typeof data !== 'string' || !optionalString(idempotencyKey))
        throw refused('Not a terminal write.');
      commit(guard);
      return writeTerminal({
        terminalId,
        data,
        ...(idempotencyKey !== undefined && { idempotencyKey }),
      });
    },
  );

  registerIpcHandler<[unknown], void>(
    IPC_CHANNELS.terminalTaskResize,
    (event, raw) => {
      const guard = pairing(event);
      const request = taskRequest(raw, TARGET.concat('cols', 'rows'));
      const { cols, rows } = request;
      const terminalId = taskShell(request, request.terminalId);
      if (typeof cols !== 'number' || typeof rows !== 'number')
        throw refused('Not a terminal resize.');
      commit(guard);
      resizeTerminal({ terminalId, cols, rows });
    },
  );

  registerIpcHandler<[unknown], void>(
    IPC_CHANNELS.terminalTaskKill,
    (event, raw) => {
      const guard = pairing(event);
      const request = taskRequest(raw, TARGET);
      const terminalId = taskShell(request, request.terminalId);
      commit(guard);
      closeTerminal({ terminalId });
    },
  );

  registerIpcHandler<[unknown], TerminalTaskReadOutputResponse>(
    IPC_CHANNELS.terminalTaskReadOutput,
    (event, raw) => {
      const guard = pairing(event);
      const request = taskRequest(raw, TARGET.concat('fromSeq'));
      const { fromSeq } = request;
      const terminalId = taskShell(request, request.terminalId);
      if (
        typeof fromSeq !== 'number' ||
        !Number.isSafeInteger(fromSeq) ||
        fromSeq < 0
      )
        throw refused('Not a terminal read.');
      const ready = outputAfter(terminalId, fromSeq, false);
      if (ready.data.length > 0 || ready.truncatedBefore) return ready;
      // Wait for output past fromSeq, the shell's end, a newer read from
      // the same caller, or the timeout, whichever comes first.
      const key = `${runtime.resolveCaller(event).principalId}\0${terminalId}`;
      reads.get(key)?.();
      return new Promise<TerminalTaskReadOutputResponse>((resolve) => {
        const finish = (answer: TerminalTaskReadOutputResponse): void => {
          clearTimeout(timer);
          stopListening();
          if (reads.get(key) === superseded) reads.delete(key);
          // A pairing that ended while the read waited gets no output.
          resolve(guard() ? answer : ready);
        };
        const superseded = (): void => finish(ready);
        const timer = setTimeout(superseded, readWaitMs);
        // An exit is read before the shell's record goes, its last output
        // already flushed.
        const stopListening = workerTerminal.addEventListener((change) => {
          if (
            (change.type === 'output' || change.type === 'exit') &&
            change.payload.terminalId === terminalId
          )
            finish(outputAfter(terminalId, fromSeq, change.type === 'exit'));
        });
        reads.set(key, superseded);
      });
    },
  );
}
