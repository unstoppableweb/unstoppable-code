import * as nodePath from 'node:path';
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

/*
 * CAN-9910 s20v2: the four archived-containers execution IPC reads (list,
 * one execution, a report, a step log) are served by the daemon only. There
 * is no in-process read left to fall back to (Ruling 17:00): a daemon that
 * is latched, unreachable, closes the session under the read, lapsed the
 * lease, ran past the read's deadline or doesn't advertise version 2 of the
 * read is refused as unavailable. Remote Control's tunnelled senders reach
 * these handlers too and take the same route.
 *
 * Every read passes ONE admission gate: at most two on the daemon at once,
 * four waiting per caller and sixteen in all, refused as busy past that. A
 * read holds its slot from admission until the daemon answers it (a reply,
 * an error or the isolated session closing at its 30 s deadline), even when its
 * caller went away first. A local timeout cannot cancel daemon work, so freeing
 * the slot early would put more than two there. A caller that goes away
 * gets `cancelled` at once, and a read whose caller left before it was sent
 * is never sent.
 *
 * The wire names a container by ids and a layout, never a folder. Replies
 * name files relative to their execution's folder; main rebuilds the paths
 * the renderer always got under its own archive folder, by path arithmetic,
 * and checks them with the executor's own state parser.
 */

/** Sends main has on the daemon at once. */
export const ARCHIVED_EXECUTION_SENDS_IN_FLIGHT = 2;
/** Reads one caller (a window, or a Remote Control bridge) may have waiting. */
export const ARCHIVED_EXECUTION_WAITING_PER_CALLER = 4;
/** Reads every caller may have waiting together. */
export const ARCHIVED_EXECUTION_WAITING_TOTAL = 16;
/** Each read's deadline on the daemon. */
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
type PathApi = Pick<
  typeof nodePath,
  'join' | 'relative' | 'isAbsolute' | 'sep'
>;

/** This route's own refusals, passed to the caller as they are. */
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

/** Who a read is for, and a signal that aborts when it goes away. */
export interface ArchivedExecutionReadCaller {
  readonly key: object;
  readonly signal: AbortSignal;
}

const callers = new WeakMap<Sender, ArchivedExecutionReadCaller>();

/**
 * One caller per renderer (an app window, or a Remote Control bridge's),
 * whose signal aborts when it is destroyed, so its waiting reads leave the
 * line and its sent reads answer `cancelled` at once.
 */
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

/** `promise`, or `cancelled` as soon as `signal` aborts. */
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

/** A slot goes to the next read waiting, else back to the pool. */
function releaseSlot(slot: number): void {
  const next = waiting.shift();
  if (next) next.admit(slot);
  else availableSlots.push(slot);
}

/** A slot, now or in arrival order; busy past the waiting bounds. */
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

/** Whether the daemon serves this read's version 2 (an attached older build may not). */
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

/** One table: what the caller gets for each outcome. */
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
  // A not_found with no code is the lapsed lease, not a missing file; a
  // deadline or outage is retried as the same request.
  if (
    (payload.kind === 'not_found' && payload.code === undefined) ||
    payload.kind === 'deadline_exceeded' ||
    payload.kind === 'unavailable' ||
    payload.kind === 'capability_unavailable'
  )
    return unavailableError();
  // Too large stays typed (resource_exhausted), so IPC presents it as one.
  if (payload.code === 'core.archive.execution.tooLarge')
    return new CanopyOperationError(payload, error);
  // The archive's other refusals keep the message main always threw, which
  // the renderer shows as it is.
  if (payload.code?.startsWith('core.archive.'))
    return new Error(payload.message);
  return new CanopyOperationError(payload, error);
}

interface ReadOptions {
  metadata: { deadlineAt: string };
  signal: AbortSignal;
}

/** One read through the gate, on the daemon only. */
async function readOnDaemon<R>(
  caller: ArchivedExecutionReadCaller,
  projectId: string,
  operation: ArchivedExecutionOperation,
  send: (session: Session, options: ReadOptions) => Promise<R>,
): Promise<R> {
  try {
    if (caller.signal.aborted) throw cancelledError();
    // The archive list's host table (all hosts today); an unselected host
    // refuses, never reads in process.
    if (!selectDaemonArchiveListRead()) throw unavailableError();
    if (getElectronDaemonHealth().isLatched()) throw unavailableError();
    const slot = await admit(caller);
    const deadline = new AbortController();
    let sent: Promise<R>;
    let reusable = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // The daemon may have been latched while this read waited.
      if (getElectronDaemonHealth().isLatched()) throw unavailableError();
      // An archive or restore main is committing lands before the daemon reads.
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
      // The caller may have left, or the daemon latched, while the session
      // was acquired.
      if (caller.signal.aborted) throw cancelledError();
      if (getElectronDaemonHealth().isLatched()) throw unavailableError();
      const session = connection.client;
      // Capture the original transport before the lease can reconnect. A
      // binding without a physical close notification cannot enforce the cap.
      const transportClosed = session.connection.transportClosed;
      if (!transportClosed || !serves(session, operation))
        throw unavailableError();
      // Only the daemon deadline can abandon a sent read. Caller cancellation
      // ends its own wait but leaves this slot occupied until settlement.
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
          // core-client can time out first and abandon its response id.
          // Both close methods can settle as soon as the local receive loop
          // ends. Keep the slot fenced until the original duplex closes.
          if (
            deadline.signal.aborted ||
            session.signal.aborted ||
            errorPayload(error)?.kind === 'deadline_exceeded'
          ) {
            reusable = false;
            deadline.abort();
            // The lifetime fence may already reject a method synchronously.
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

/**
 * The wire parameters, checked against the operation's own schema before the
 * read takes a slot: an oversized id never waits in the queue. The message
 * echoes nothing of the request.
 */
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

function isInside(root: string, path: string, pathApi: PathApi): boolean {
  const relative = pathApi.relative(root, path);
  return (
    relative !== '' &&
    relative !== '..' &&
    !relative.startsWith(`..${pathApi.sep}`) &&
    !pathApi.isAbsolute(relative)
  );
}

/** An archive-relative path under the execution's folder; null when it isn't one. */
export function archivedExecutionFilePath(
  executionsDir: string,
  executionId: string,
  relativePath: string,
  pathApi: PathApi = nodePath,
): string | null {
  if (!isArchiveRelativePath(relativePath)) return null;
  const path = pathApi.join(
    executionsDir,
    executionId,
    ...relativePath.split('/'),
  );
  return isInside(pathApi.join(executionsDir, executionId), path, pathApi)
    ? path
    : null;
}

/**
 * A served state as the renderer always got it: origin paths back in place
 * and each artifact path under this container's executions folder. One that
 * doesn't resolve there is left out. Pure path arithmetic.
 */
export function rehydrateArchivedExecutionRecord(
  served: ArchiveExecutionState,
  executionsDir: string,
  pathApi: PathApi = nodePath,
): Record<string, unknown> {
  const record: Record<string, unknown> = { ...served };
  delete record.pathForm;
  delete record.origin;
  // Artifacts first: the origin's paths are put back as recorded. The
  // executor's output-dir env names the run's own (archived) folder.
  return restoreArchiveExecutionOrigin(
    mapArchiveExecutionOutputDirEnv(
      mapArchiveExecutionArtifactPaths(
        record,
        (relative) =>
          archivedExecutionFilePath(
            executionsDir,
            served.id,
            relative,
            pathApi,
          ) ?? undefined,
      ),
      (entry) =>
        entry === '' ? pathApi.join(executionsDir, served.id) : entry,
    ),
    served.origin,
  );
}

/** The served state, rebuilt and checked by the executor's own state parser. */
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
  // The daemon's parse already backfilled a legacy run's inputs; this second
  // parse sees them and would call them persisted.
  const persisted: unknown = served.inputs_persisted;
  if (typeof persisted === 'boolean') state.inputs_persisted = persisted;
  return state;
}

/** The step log's locator: its recorded path inside the execution, else the step. */
export function archivedStepLogLocator(
  request: ArchivedContainerReadExecutionStepLogRequest,
  pathApi: Pick<PathApi, 'sep'> = nodePath,
): ArchiveExecutionLogLocator {
  if (request.logFilePath) {
    const relativePath = archiveRelativeOutputPath(
      request.logFilePath,
      request.executionId,
      pathApi.sep === '\\' ? '\\' : '/',
    );
    // A recorded path that doesn't resolve inside its execution is refused,
    // as main always refused it.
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

/** `archived-containers:list-executions`, validated by the IPC handler. */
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

/** `archived-containers:read-execution`, validated by the IPC handler. */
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

/** `archived-containers:read-execution-report`, validated by the IPC handler. */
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

/** `archived-containers:read-execution-step-log`, validated by the IPC handler. */
export async function readArchivedExecutionStepLogOnDaemon(
  sender: Sender,
  request: ArchivedContainerReadExecutionStepLogRequest,
): Promise<ArchivedContainerReadExecutionStepLogResponse> {
  // Ruling 11:50 applies the same bounded prefix to every sender.
  // Refused before it takes a slot.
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

/** An attachment file path under the container's attachments folder; null when invalid. */
export function archivedAttachmentFilePath(
  attachmentsDir: string,
  filename: string,
  pathApi: PathApi = nodePath,
): string | null {
  if (!isArchiveAttachmentFilename(filename)) return null;
  const path = pathApi.join(attachmentsDir, filename);
  return isInside(attachmentsDir, path, pathApi) ? path : null;
}

/** `archived-containers:list-attachments` (CAN-9908), validated by the IPC handler. */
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

/** `archived-containers:list-plans` (CAN-9910 S-AP), validated by the IPC handler. */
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
