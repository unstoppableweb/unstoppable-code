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
    repository = LedgerRepository.open({ databasePath: data.dbPath });
  } catch (error) {
    report(port, { type: 'openFailed', error: toLedgerStorageError(error) });
    return;
  }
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
