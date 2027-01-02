import { isLedgerStoreError, type LedgerRepository } from './store';
import {
  isLedgerStorageArguments,
  isLedgerStorageMethod,
  toLedgerStorageJson,
  type LedgerStorageArguments,
  type LedgerStorageError,
  type LedgerStorageMethod,
} from './storage-worker-contract';

const UNKNOWN_METHOD_MESSAGE = 'The Ledger storage method is not supported';
const MALFORMED_REQUEST_MESSAGE = 'The Ledger storage request is malformed';
const UNEXPECTED_FAILURE_MESSAGE =
  'The Ledger storage call failed unexpectedly';

type LedgerStorageHandler<Method extends LedgerStorageMethod> = (
  repository: LedgerRepository,
  ...args: LedgerStorageArguments[Method]
) => unknown;

type LedgerStorageHandlers = {
  readonly [Method in LedgerStorageMethod]: LedgerStorageHandler<Method>;
};

const HANDLERS: LedgerStorageHandlers = {
  getAuthorityId: (repository) => repository.authorityId,
  bindScope: (repository, input) => repository.bindScope(input),
  findScope: (repository, input) => repository.findScope(input),
  bindGlobalScope: (repository, input) => repository.bindGlobalScope(input),
  findGlobalScope: (repository, input) => repository.findGlobalScope(input),
  getScope: (repository, ledgerId) => repository.getScope(ledgerId),
  registerActor: (repository, input) => repository.registerActor(input),
  listActors: (repository, ledgerId) => repository.listActors(ledgerId),
  addEntry: (repository, input) => repository.addEntry(input),
  listPendingTitles: (repository) => repository.listPendingTitles(),
  recordPendingTitleAttempt: (repository, input) =>
    repository.recordPendingTitleAttempt(input),
  resolvePendingTitle: (repository, input) =>
    repository.resolvePendingTitle(input),
  updateEntry: (repository, input) => repository.updateEntry(input),
  handBackEntry: (repository, input) => repository.handBackEntry(input),
  publishSummary: (repository, input) => repository.publishSummary(input),
  listReceiptKeys: (repository, input) => repository.listReceiptKeys(input),
  getEntry: (repository, input) => repository.getEntry(input),
  searchEntries: (repository, input) => repository.searchEntries(input),
  listChanges: (repository, input) => repository.listChanges(input),
  listRollups: (repository, input) => repository.listRollups(input),
  getWorkSummary: (repository, input) => repository.getWorkSummary(input),
  getStorageCounts: (repository) => repository.getStorageCounts(),
  listScopes: (repository) => repository.listScopes(),
  findContainerScopes: (repository, input) =>
    repository.findContainerScopes(input),
  setScopeLifecycle: (repository, input) => repository.setScopeLifecycle(input),
  rebindScope: (repository, input) => repository.rebindScope(input),
  purgeScope: (repository, ledgerId) => repository.purgeScope(ledgerId),
  listSyncScopes: (repository) => repository.listSyncScopes(),
  getScopeSync: (repository, ledgerId) => repository.getScopeSync(ledgerId),
  readOutbox: (repository, input) => repository.readOutbox(input),
  acknowledgeOutbox: (repository, input) => repository.acknowledgeOutbox(input),
  recordMirrorAudience: (repository, input) =>
    repository.recordMirrorAudience(input),
  setScopeRepair: (repository, input) => repository.setScopeRepair(input),
  rebindAccount: (repository, input) => repository.rebindAccount(input),
};

class LedgerStorageRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LedgerStorageRequestError';
  }
}

export function ledgerStorageInternalError(
  message: string,
): LedgerStorageError {
  return { reason: 'INTERNAL', message };
}

export function toLedgerStorageError(error: unknown): LedgerStorageError {
  if (error instanceof LedgerStorageRequestError) {
    return ledgerStorageInternalError(error.message);
  }
  if (!isLedgerStoreError(error)) {
    return ledgerStorageInternalError(UNEXPECTED_FAILURE_MESSAGE);
  }
  return {
    reason: error.reason,
    message: error.message,
    details: toLedgerStorageJson(error.toDetails()) ?? { reason: error.reason },
  };
}

export function refuseLedgerStorageCall(
  method: string,
  args: unknown,
): LedgerStorageError | null {
  if (!isLedgerStorageMethod(method)) {
    return ledgerStorageInternalError(UNKNOWN_METHOD_MESSAGE);
  }
  return isLedgerStorageArguments(method, args)
    ? null
    : ledgerStorageInternalError(MALFORMED_REQUEST_MESSAGE);
}

export type LedgerStorageCallResult =
  | { readonly ok: true; readonly result: unknown }
  | { readonly ok: false; readonly error: LedgerStorageError };

function runMethod<Method extends LedgerStorageMethod>(
  repository: LedgerRepository,
  method: Method,
  args: unknown,
): unknown {
  if (!isLedgerStorageArguments(method, args)) {
    throw new LedgerStorageRequestError(MALFORMED_REQUEST_MESSAGE);
  }
  const handler: LedgerStorageHandler<Method> = HANDLERS[method];
  return handler(repository, ...args);
}

export function runLedgerStorageCall(
  repository: LedgerRepository,
  method: string,
  args: unknown,
): LedgerStorageCallResult {
  try {
    if (!isLedgerStorageMethod(method)) {
      throw new LedgerStorageRequestError(UNKNOWN_METHOD_MESSAGE);
    }
    return { ok: true, result: runMethod(repository, method, args) };
  } catch (error) {
    return { ok: false, error: toLedgerStorageError(error) };
  }
}
