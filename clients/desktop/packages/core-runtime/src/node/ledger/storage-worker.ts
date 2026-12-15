import { parentPort, workerData, type MessagePort } from 'node:worker_threads';
import { LedgerRepository } from './store';
import {
  ledgerStorageInternalError,
  runLedgerStorageCall,
  toLedgerStorageError,
} from './storage-dispatch';
import {
  isLedgerStorageRequest,
  isLedgerStorageWorkerData,
  readLedgerStorageRequestId,
  type LedgerStorageRequest,
  type LedgerStorageResponse,
  type LedgerStorageStartupMessage,
} from './storage-worker-contract';

/*
 * The Ledger storage worker: a thread inside the main process that holds the
 * Ledger database's only connection, so synchronous SQLite stays off the main
 * event loop. It opens the database once, reports `ready` or `openFailed`, and
 * then runs each request's repository method to completion before it reads the
 * next, so every command is serialized on that one connection.
 *
 * `Worker.terminate()` cannot interrupt native SQLite: a timed-out write may
 * have committed while its caller receives `STORAGE_UNAVAILABLE` (CAN-5329).
 * Node closes the connection during teardown, before the host sees `exit`,
 * releasing the database lock for the next opener.
 *
 * Nothing here logs. Error messages are fixed, content-free text with no entry
 * text, paths or SQL values; only a store error's protocol details can carry
 * the current entry.
 */

const INVALID_CONFIGURATION_MESSAGE =
  'The Ledger storage worker was started without a database path';
const MALFORMED_REQUEST_MESSAGE = 'The Ledger storage request is malformed';
const UNSENDABLE_RESULT_MESSAGE = 'The Ledger storage result could not be sent';

function answer(
  repository: LedgerRepository,
  request: LedgerStorageRequest,
): LedgerStorageResponse {
  const outcome = runLedgerStorageCall(
    repository,
    request.method,
    request.args,
  );
  return outcome.ok
    ? { id: request.id, ok: true, result: outcome.result }
    : { id: request.id, ok: false, error: outcome.error };
}

function respond(port: MessagePort, response: LedgerStorageResponse): void {
  try {
    port.postMessage(response);
  } catch {
    // A result that cannot be cloned must still answer its request.
    const failure: LedgerStorageResponse = {
      id: response.id,
      ok: false,
      error: ledgerStorageInternalError(UNSENDABLE_RESULT_MESSAGE),
    };
    port.postMessage(failure);
  }
}

function receive(
  port: MessagePort,
  repository: LedgerRepository,
  message: unknown,
): void {
  if (isLedgerStorageRequest(message)) {
    respond(port, answer(repository, message));
    return;
  }
  // The host sends only requests. Answer a malformed one when it has an id,
  // so the caller fails at once instead of waiting for its timeout.
  const id = readLedgerStorageRequestId(message);
  if (id !== undefined) {
    respond(port, {
      id,
      ok: false,
      error: ledgerStorageInternalError(MALFORMED_REQUEST_MESSAGE),
    });
  }
}

function report(port: MessagePort, message: LedgerStorageStartupMessage): void {
  port.postMessage(message);
}

function start(port: MessagePort, data: unknown): void {
  if (!isLedgerStorageWorkerData(data)) {
    report(port, {
      type: 'openFailed',
      error: ledgerStorageInternalError(INVALID_CONFIGURATION_MESSAGE),
    });
    return;
  }
  let repository: LedgerRepository;
  try {
    // Creates, migrates and exclusively locks the database. Another holder
    // fails the open with WRITER_UNAVAILABLE, having written nothing.
    repository = LedgerRepository.open({ databasePath: data.dbPath });
  } catch (error) {
    // Without a listener the thread then exits on its own.
    report(port, { type: 'openFailed', error: toLedgerStorageError(error) });
    return;
  }
  // Listening keeps the thread, and so the connection and its lock, alive
  // until the host terminates it.
  port.on('message', (message: unknown): void =>
    receive(port, repository, message),
  );
  report(port, { type: 'ready' });
}

const port = parentPort;
if (port === null) {
  throw new Error('The Ledger storage worker must run in a worker thread');
}
start(port, workerData);
