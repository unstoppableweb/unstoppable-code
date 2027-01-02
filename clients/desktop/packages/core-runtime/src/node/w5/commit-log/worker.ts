import { dirname } from 'node:path';
import type { MessagePort } from 'node:worker_threads';
import {
  recoverW5CommitLog,
  type W5DurabilityPort,
  type W5RecoveryReport,
  type W5ProcessFileLock,
} from './apply';
import type { W5ConfinedFileReaderSource } from './capture-contract';
import { W5CommitLog } from './commit-log';
import { anchorW5CaptureRoot, ensureW5DataRoot } from './data-root';
import {
  isW5CommitLogRequest,
  isW5CommitLogWorkerData,
  readW5CommitLogRequestId,
  w5ClockMs,
  type W5CommitLogRequest,
  type W5CommitLogResponse,
  type W5CommitLogStartupMessage,
  type W5WorkerStartupStep,
} from './worker-contract';
import {
  MALFORMED_REQUEST_MESSAGE,
  W5CommitLogRequestHandler,
  toW5CommitLogWorkerError,
} from './worker-requests';

export interface W5CommitLogWorkerHost {
  readonly durability: W5DurabilityPort;
  readonly processLock?: W5ProcessFileLock;
  readonly os: NodeJS.Platform | null;
  readonly confinedReader?: W5ConfinedFileReaderSource;
}

const INVALID_CONFIGURATION_MESSAGE =
  'The W5 commit log worker was started without a database path and root';
const UNSENDABLE_RESULT_MESSAGE = 'The W5 commit log result could not be sent';

function respond(port: MessagePort, response: W5CommitLogResponse): void {
  try {
    port.postMessage(response);
  } catch {
    port.postMessage({
      id: response.id,
      ok: false,
      error: { kind: 'failed', message: UNSENDABLE_RESULT_MESSAGE },
    } satisfies W5CommitLogResponse);
  }
}

async function answer(
  worker: W5CommitLogRequestHandler,
  request: W5CommitLogRequest,
): Promise<W5CommitLogResponse> {
  try {
    return {
      id: request.id,
      ok: true,
      result: await worker.dispatch(request),
    };
  } catch (error) {
    return {
      id: request.id,
      ok: false,
      error: toW5CommitLogWorkerError(error),
    };
  }
}

function listen(port: MessagePort, worker: W5CommitLogRequestHandler): void {
  port.on('message', (message: unknown): void => {
    if (isW5CommitLogRequest(message)) {
      void answer(worker, message).then((response) => respond(port, response));
      return;
    }
    const id = readW5CommitLogRequestId(message);
    if (id !== undefined) {
      respond(port, {
        id,
        ok: false,
        error: { kind: 'malformed', message: MALFORMED_REQUEST_MESSAGE },
      });
    }
  });
}

function report(port: MessagePort, message: W5CommitLogStartupMessage): void {
  port.postMessage(message);
}

export async function runW5CommitLogWorker(
  port: MessagePort,
  data: unknown,
  host: W5CommitLogWorkerHost,
): Promise<void> {
  if (!isW5CommitLogWorkerData(data)) {
    report(port, {
      type: 'openFailed',
      error: { kind: 'malformed', message: INVALID_CONFIGURATION_MESSAGE },
    });
    return;
  }
  const begin = (step: W5WorkerStartupStep): void =>
    report(port, { type: 'step', step, atMs: w5ClockMs() });
  let log: W5CommitLog;
  let recovery: W5RecoveryReport;
  let captureRoot: string | undefined;
  try {
    begin('open_log');
    log = W5CommitLog.open(data.dbPath, {
      onUpgrade: () => begin('upgrade_schema'),
    });
  } catch (error) {
    report(port, {
      type: 'openFailed',
      error: toW5CommitLogWorkerError(error),
    });
    return;
  }
  try {
    begin('prepare_folders');
    await ensureW5DataRoot(
      data.root,
      host.durability.syncDirectory,
      data.dataRoot === undefined
        ? {}
        : { dataRoot: data.dataRoot, dbFolder: dirname(data.dbPath) },
    );
    begin('recover_commits');
    recovery = await recoverW5CommitLog(log, {
      onRecoveryStep: begin,
      root: data.root,
      durability: host.durability,
      processLock: host.processLock,
      healCleanConflictOperations:
        data.healCleanConflictOperations === undefined
          ? undefined
          : new Set(data.healCleanConflictOperations),
      onAbandoned: (entry) =>
        process.stderr.write(
          `W5 launch abandoned clean conflict: commit ${entry.commitId}, ${entry.operation}\n`,
        ),
    });
    const details = log.listRecoveryRequiredCommitDiagnostics();
    if (details.length > 0) recovery.recoveryRequiredDetails = details;
    begin('anchor_root');
    captureRoot = await anchorW5CaptureRoot(data.root, data.captureRoot);
  } catch (error) {
    log.close();
    report(port, {
      type: 'openFailed',
      error: toW5CommitLogWorkerError(error),
    });
    return;
  }
  listen(
    port,
    new W5CommitLogRequestHandler(
      log,
      { ...data, ...(captureRoot !== undefined && { captureRoot }) },
      recovery,
      host.durability,
      host.os,
      host.confinedReader,
      host.processLock,
    ),
  );
  report(port, {
    type: 'ready',
    ...(captureRoot !== undefined && { captureRoot }),
  });
}
