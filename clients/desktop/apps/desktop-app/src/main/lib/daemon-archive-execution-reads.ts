import { isAbsolute, join, relative, sep } from 'node:path';
import type { IpcMainInvokeEvent } from 'electron';
import { CanopyClientError } from '@canopy/core-client';
import { CanopyOperationError } from '@canopy/core-runtime';
import {
  parseExecutionStateText,
  summarizeExecutionStates,
} from '@canopy/execution-engine/node/pipelines/executor';
import { isTrackedPlanData } from '@canopy/desktop-shared/types';
import type {
  ArchivedContainerIdentityRequest,
  ArchivedContainerListAttachmentsResponse,
  ArchivedContainerListExecutionsResponse,
  ArchivedContainerListPlansResponse,
  ArchivedContainerReadExecutionReportRequest,
  ArchivedContainerReadExecutionReportResponse,
  ArchivedContainerReadExecutionRequest,
  ArchivedContainerReadExecutionResponse,
  ArchivedContainerReadExecutionStepLogRequest,
  ArchivedContainerReadExecutionStepLogResponse,
  WorkspaceAttachmentItem,
} from '@canopy/desktop-shared/types';
import type { ExecutionState } from '@canopy/execution-engine/types/pipeline';
import {
  ARCHIVE_EXECUTION_OPERATION_VERSION,
  CORE_ARCHIVE_EXECUTION_QUERY_DEFINITIONS,
  archiveRelativeOutputPath,
  isArchiveAttachmentFilename,
  isArchiveRelativePath,
  mapArchiveExecutionArtifactPaths,
  mapArchiveExecutionOutputDirEnv,
  restoreArchiveExecutionOrigin,
  type ArchiveExecutionLogLocator,
  type ArchiveExecutionState,
  type ArchiveLayout,
} from '@canopy/protocol/canopy-core';
import { isRemoteBridgeSender } from '../remote-control/host/bridge-window';
import { daemonUnreachableReason } from '../canopy-runtime/electron-daemon-connection';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import {
  acquireDaemonArchiveReadSession,
  archiveReadSessionFailure,
  selectDaemonArchiveListRead,
} from './daemon-archive-list-route';
import {
  getArchivedContainerAttachmentsDir,
  getArchivedContainerExecutionsDir,
  isAppManagedChatWorkspace,
} from './paths';

export const ARCHIVED_EXECUTION_SENDS_IN_FLIGHT = 2;
export const ARCHIVED_EXECUTION_WAITING_PER_CALLER = 4;
export const ARCHIVED_EXECUTION_WAITING_TOTAL = 16;
export const ARCHIVED_EXECUTION_READ_DEADLINE_MS = 30_000;

export type ArchivedExecutionOperation =
  | 'core.archive.attachment.list'
  | 'core.archive.execution.list'
  | 'core.archive.execution.get'
  | 'core.archive.execution.report.read'
  | 'core.archive.execution.log.read'
  | 'core.archive.plan.list';

type Session = Awaited<
  ReturnType<typeof acquireDaemonArchiveReadSession>
>['client'];
type Sender = IpcMainInvokeEvent['sender'];

const ownRefusals = new WeakSet<object>();

function own(error: CanopyOperationError): CanopyOperationError {
  ownRefusals.add(error);
  return error;
}

function unavailableError(): CanopyOperationError {
  return own(
    new CanopyOperationError({
      kind: 'unavailable',
      message:
        "The app's background service is unavailable. Try again in a moment.",
      retry: { kind: 'same_request' },
    }),
  );
}

function busyError(): CanopyOperationError {
  return own(
    new CanopyOperationError({
      kind: 'resource_exhausted',
      code: 'core.archive.execution.busy',
      message: 'Too many archived execution reads are waiting. Try again.',
      retry: { kind: 'same_request' },
    }),
  );
}

function cancelledError(): CanopyOperationError {
  return own(
    new CanopyOperationError({
      kind: 'cancelled',
      message: 'The read was cancelled.',
      retry: { kind: 'never' },
    }),
  );
}

function internalError(message: string): CanopyOperationError {
  return own(
    new CanopyOperationError({
      kind: 'internal',
      message,
      retry: { kind: 'never' },
    }),
  );
}

export interface ArchivedExecutionReadCaller {
  readonly key: object;
  readonly signal: AbortSignal;
}

const callers = new WeakMap<Sender, ArchivedExecutionReadCaller>();

export function archivedExecutionReadCallerOf(
  sender: Sender,
): ArchivedExecutionReadCaller {
  const known = callers.get(sender);
  if (known) return known;
  const owner = new AbortController();
  if (sender.isDestroyed()) owner.abort();
  else sender.once('destroyed', () => owner.abort());
  const caller = { key: sender, signal: owner.signal };
  callers.set(sender, caller);
  return caller;
}

function untilAborted<R>(
  promise: Promise<R>,
  signal: AbortSignal,
  refusal = cancelledError,
): Promise<R> {
  return new Promise<R>((resolve, reject) => {
    const abort = (): void => reject(refusal());
    if (signal.aborted) {
      abort();
      return;
    }
    signal.addEventListener('abort', abort, { once: true });
    promise.then(resolve, reject).finally(() => {
      signal.removeEventListener('abort', abort);
    });
  });
}

interface Waiter {
  readonly caller: object;
  readonly admit: (slot: number) => void;
}

const availableSlots = Array.from(
  { length: ARCHIVED_EXECUTION_SENDS_IN_FLIGHT },
  (_, slot) => slot,
);
const waiting: Waiter[] = [];

function releaseSlot(slot: number): void {
  const next = waiting.shift();
  if (next) next.admit(slot);
  else availableSlots.push(slot);
}

async function admit(caller: ArchivedExecutionReadCaller): Promise<number> {
  const available = availableSlots.pop();
  if (available !== undefined) return available;
  const mine = waiting.filter((waiter) => waiter.caller === caller.key).length;
  if (
    waiting.length >= ARCHIVED_EXECUTION_WAITING_TOTAL ||
    mine >= ARCHIVED_EXECUTION_WAITING_PER_CALLER
  ) {
    throw busyError();
  }
  return new Promise<number>((resolve, reject) => {
    const waiter: Waiter = {
      caller: caller.key,
      admit: (slot) => {
        caller.signal.removeEventListener('abort', leave);
        resolve(slot);
      },
    };
    const leave = (): void => {
      const index = waiting.indexOf(waiter);
      if (index >= 0) waiting.splice(index, 1);
      reject(cancelledError());
    };
    waiting.push(waiter);
    caller.signal.addEventListener('abort', leave, { once: true });
  });
}

function serves(
  session: Session,
  operation: ArchivedExecutionOperation,
): boolean {
  return (
    session.manifest.has('operations', operation) &&
    session.manifest.schemaRevisions?.get(operation) ===
      ARCHIVE_EXECUTION_OPERATION_VERSION
  );
}

function errorPayload(
  error: unknown,
): CanopyClientError['payload'] | undefined {
  return error instanceof CanopyClientError ||
    error instanceof CanopyOperationError
    ? error.payload
    : undefined;
}

function callerError(error: unknown): unknown {
  if (typeof error === 'object' && error !== null && ownRefusals.has(error))
    return error;
  const reason = daemonUnreachableReason(error);
  if (reason !== null) {
    getElectronDaemonHealth().noteFallback('archive_list_reads', reason);
    return unavailableError();
  }
  const payload = errorPayload(error);
  if (payload === undefined) return error;
  if (
    (payload.kind === 'not_found' && payload.code === undefined) ||
    payload.kind === 'deadline_exceeded' ||
    payload.kind === 'unavailable' ||
    payload.kind === 'capability_unavailable'
  )
    return unavailableError();
  if (payload.code === 'core.archive.execution.tooLarge')
    return new CanopyOperationError(payload, error);
  if (payload.code?.startsWith('core.archive.'))
    return new Error(payload.message);
  return new CanopyOperationError(payload, error);
}

interface ReadOptions {
  metadata: { deadlineAt: string };
  signal: AbortSignal;
}

async function readOnDaemon<R>(
  caller: ArchivedExecutionReadCaller,
  projectId: string,
  operation: ArchivedExecutionOperation,
  send: (session: Session, options: ReadOptions) => Promise<R>,
): Promise<R> {
  try {
    if (caller.signal.aborted) throw cancelledError();
    if (!selectDaemonArchiveListRead()) throw unavailableError();
    if (getElectronDaemonHealth().isLatched()) throw unavailableError();
    const slot = await admit(caller);
    const deadline = new AbortController();
    let sent: Promise<R>;
    let reusable = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      if (getElectronDaemonHealth().isLatched()) throw unavailableError();
      await untilAborted(
        import('./archived-containers').then((archives) =>
          archives.waitForArchivedContainerWrites(projectId),
        ),
        caller.signal,
      );
      const connection = await untilAborted(
        acquireDaemonArchiveReadSession(slot),
        caller.signal,
      );
      if (caller.signal.aborted) throw cancelledError();
      if (getElectronDaemonHealth().isLatched()) throw unavailableError();
      const session = connection.client;
      const transportClosed = session.connection.transportClosed;
      if (!transportClosed || !serves(session, operation))
        throw unavailableError();
      const wire = new AbortController();
      const deadlineAt = new Date(
        Date.now() + ARCHIVED_EXECUTION_READ_DEADLINE_MS,
      ).toISOString();
      timer = setTimeout(
        () => deadline.abort(),
        ARCHIVED_EXECUTION_READ_DEADLINE_MS,
      );
      timer.unref?.();
      const query = send(session, {
        metadata: { deadlineAt },
        signal: wire.signal,
      });
      sent = untilAborted(query, deadline.signal, unavailableError).catch(
        async (error: unknown) => {
          if (
            deadline.signal.aborted ||
            session.signal.aborted ||
            errorPayload(error)?.kind === 'deadline_exceeded'
          ) {
            reusable = false;
            deadline.abort();
            await Promise.allSettled([
              Promise.resolve().then(() => session.close()),
              Promise.resolve().then(() => connection.close()),
            ]);
            await transportClosed;
            reusable = true;
            wire.abort();
            throw unavailableError();
          }
          throw archiveReadSessionFailure(session, error);
        },
      );
    } catch (error) {
      clearTimeout(timer);
      releaseSlot(slot);
      throw error;
    }
    sent = sent.finally(() => {
      clearTimeout(timer);
      if (reusable) releaseSlot(slot);
    });
    return await untilAborted(
      untilAborted(sent, deadline.signal, unavailableError),
      caller.signal,
    );
  } catch (error) {
    throw callerError(error);
  }
}

function checked<P>(operation: ArchivedExecutionOperation, params: P): P {
  if (
    !CORE_ARCHIVE_EXECUTION_QUERY_DEFINITIONS[operation].params.safeParse(
      params,
    ).success
  )
    throw new Error('Invalid archived execution request');
  return params;
}

function layoutOf(projectId: string): ArchiveLayout {
  return isAppManagedChatWorkspace(projectId) ? 'appManaged' : 'workspace';
}

function containerParams(request: ArchivedContainerIdentityRequest): {
  workspaceId: string;
  archiveId: string;
  layout: ArchiveLayout;
} {
  return {
    workspaceId: request.projectId,
    archiveId: request.containerId,
    layout: layoutOf(request.projectId),
  };
}

function isInside(root: string, path: string): boolean {
  const fromRoot = relative(root, path);
  return (
    fromRoot !== '' &&
    fromRoot !== '..' &&
    !fromRoot.startsWith(`..${sep}`) &&
    !isAbsolute(fromRoot)
  );
}

export function archivedExecutionFilePath(
  executionsDir: string,
  executionId: string,
  relativePath: string,
): string | null {
  if (!isArchiveRelativePath(relativePath)) return null;
  const path = join(executionsDir, executionId, ...relativePath.split('/'));
  return isInside(join(executionsDir, executionId), path) ? path : null;
}

export function rehydrateArchivedExecutionRecord(
  served: ArchiveExecutionState,
  executionsDir: string,
): Record<string, unknown> {
  const record: Record<string, unknown> = { ...served };
  delete record.pathForm;
  delete record.origin;
  return restoreArchiveExecutionOrigin(
    mapArchiveExecutionOutputDirEnv(
      mapArchiveExecutionArtifactPaths(
        record,
        (relativePath) =>
          archivedExecutionFilePath(executionsDir, served.id, relativePath) ??
          undefined,
      ),
      (entry) => (entry === '' ? join(executionsDir, served.id) : entry),
    ),
    served.origin,
  );
}

function rehydrateArchivedExecution(
  served: ArchiveExecutionState,
  executionId: string,
  executionsDir: string,
): ExecutionState {
  if (served.id !== executionId)
    throw internalError('The daemon answered for another execution.');
  let state: ExecutionState;
  try {
    state = parseExecutionStateText(
      JSON.stringify(rehydrateArchivedExecutionRecord(served, executionsDir)),
      executionId,
      executionsDir,
    );
  } catch {
    throw internalError('The daemon answered with an invalid execution.');
  }
  const persisted: unknown = served.inputs_persisted;
  if (typeof persisted === 'boolean') state.inputs_persisted = persisted;
  return state;
}

export function archivedStepLogLocator(
  request: ArchivedContainerReadExecutionStepLogRequest,
): ArchiveExecutionLogLocator {
  if (request.logFilePath) {
    const relativePath = archiveRelativeOutputPath(
      request.logFilePath,
      request.executionId,
      sep === '\\' ? '\\' : '/',
    );
    if (relativePath === null) throw new Error('Invalid archived output path');
    return { kind: 'relativePath', relativePath };
  }
  return {
    kind: 'step',
    jobId: request.jobId,
    stepId: request.stepId,
    ...(request.attempt !== undefined ? { attempt: request.attempt } : {}),
    ...(request.iteration !== undefined
      ? { iteration: request.iteration }
      : {}),
    ...(request.recovery !== undefined ? { recovery: request.recovery } : {}),
  };
}

export async function listArchivedExecutionsOnDaemon(
  sender: Sender,
  request: ArchivedContainerIdentityRequest,
): Promise<ArchivedContainerListExecutionsResponse> {
  const local = !isRemoteBridgeSender(sender);
  const executionsDir = getArchivedContainerExecutionsDir(
    request.projectId,
    request.containerId,
  );
  const params = checked(
    'core.archive.execution.list',
    containerParams(request),
  );
  const result = await readOnDaemon(
    archivedExecutionReadCallerOf(sender),
    request.projectId,
    'core.archive.execution.list',
    (session, options) =>
      session.query('core.archive.execution.list', params, options),
  );
  const entries = summarizeExecutionStates(
    result.states.map((state) =>
      rehydrateArchivedExecution(state, state.id, executionsDir),
    ),
  );
  const statesById: Record<string, ExecutionState> = {};
  for (const entry of entries) statesById[entry.summary.id] = entry.state;
  return {
    executions: entries.map((entry) => entry.summary),
    statesById,
    ...(local && result.omitted.length ? { omitted: result.omitted } : {}),
  };
}

export async function readArchivedExecutionOnDaemon(
  sender: Sender,
  request: ArchivedContainerReadExecutionRequest,
): Promise<ArchivedContainerReadExecutionResponse> {
  const executionsDir = getArchivedContainerExecutionsDir(
    request.projectId,
    request.containerId,
  );
  const params = checked('core.archive.execution.get', {
    ...containerParams(request),
    executionId: request.executionId,
  });
  const result = await readOnDaemon(
    archivedExecutionReadCallerOf(sender),
    request.projectId,
    'core.archive.execution.get',
    (session, options) =>
      session.query('core.archive.execution.get', params, options),
  );
  return rehydrateArchivedExecution(
    result.execution,
    request.executionId,
    executionsDir,
  );
}

export async function readArchivedExecutionReportOnDaemon(
  sender: Sender,
  request: ArchivedContainerReadExecutionReportRequest,
): Promise<ArchivedContainerReadExecutionReportResponse> {
  const local = !isRemoteBridgeSender(sender);
  const executionsDir = getArchivedContainerExecutionsDir(
    request.projectId,
    request.containerId,
  );
  const params = checked('core.archive.execution.report.read', {
    ...containerParams(request),
    executionId: request.executionId,
    kind: request.kind,
  });
  const result = await readOnDaemon(
    archivedExecutionReadCallerOf(sender),
    request.projectId,
    'core.archive.execution.report.read',
    (session, options) =>
      session.query('core.archive.execution.report.read', params, options),
  );
  const filePath = archivedExecutionFilePath(
    executionsDir,
    request.executionId,
    result.relativePath,
  );
  if (filePath === null)
    throw internalError('The daemon answered with an invalid report path.');
  return {
    content: result.content,
    filePath,
    ...(local && result.truncated ? { truncated: true } : {}),
  };
}

export async function readArchivedExecutionStepLogOnDaemon(
  sender: Sender,
  request: ArchivedContainerReadExecutionStepLogRequest,
): Promise<ArchivedContainerReadExecutionStepLogResponse> {
  const params = checked('core.archive.execution.log.read', {
    ...containerParams(request),
    executionId: request.executionId,
    locator: archivedStepLogLocator(request),
  });
  const result = await readOnDaemon(
    archivedExecutionReadCallerOf(sender),
    request.projectId,
    'core.archive.execution.log.read',
    (session, options) =>
      session.query('core.archive.execution.log.read', params, options),
  );
  return {
    lines: result.lines,
    ...(result.truncated
      ? { truncated: true as const, truncatedBytes: result.prefixBytes }
      : {}),
  };
}

export function archivedAttachmentFilePath(
  attachmentsDir: string,
  filename: string,
): string | null {
  if (!isArchiveAttachmentFilename(filename)) return null;
  const path = join(attachmentsDir, filename);
  return isInside(attachmentsDir, path) ? path : null;
}

export async function listArchivedAttachmentsOnDaemon(
  sender: Sender,
  request: ArchivedContainerIdentityRequest,
): Promise<ArchivedContainerListAttachmentsResponse> {
  const attachmentsDir = getArchivedContainerAttachmentsDir(
    request.projectId,
    request.containerId,
  );
  const params = checked(
    'core.archive.attachment.list',
    containerParams(request),
  );
  const result = await readOnDaemon(
    archivedExecutionReadCallerOf(sender),
    request.projectId,
    'core.archive.attachment.list',
    (session, options) =>
      session.query('core.archive.attachment.list', params, options),
  );
  if (!result || !Array.isArray(result.attachments)) {
    throw internalError('The daemon answered with an invalid attachment list.');
  }
  const attachments: WorkspaceAttachmentItem[] = [];
  for (const entry of result.attachments) {
    if (typeof entry !== 'object' || entry === null) {
      throw internalError(
        'The daemon answered with an invalid attachment entry.',
      );
    }
    const absolutePath =
      typeof entry.filename === 'string'
        ? archivedAttachmentFilePath(attachmentsDir, entry.filename)
        : null;
    if (
      absolutePath === null ||
      typeof entry.sizeBytes !== 'number' ||
      !Number.isSafeInteger(entry.sizeBytes) ||
      entry.sizeBytes < 0 ||
      typeof entry.createdAt !== 'string' ||
      !Number.isFinite(Date.parse(entry.createdAt))
    ) {
      throw internalError(
        'The daemon answered with an invalid attachment entry.',
      );
    }
    attachments.push({
      filename: entry.filename,
      absolutePath,
      sizeBytes: entry.sizeBytes,
      createdAt: entry.createdAt,
    });
  }
  return { attachments };
}

export async function listArchivedPlansOnDaemon(
  sender: Sender,
  request: ArchivedContainerIdentityRequest,
): Promise<ArchivedContainerListPlansResponse> {
  const params = checked('core.archive.plan.list', containerParams(request));
  const result = await readOnDaemon(
    archivedExecutionReadCallerOf(sender),
    request.projectId,
    'core.archive.plan.list',
    (session, options) =>
      session.query('core.archive.plan.list', params, options),
  );
  const plans: unknown[] = result.plans;
  return { plans: plans.filter(isTrackedPlanData) };
}
