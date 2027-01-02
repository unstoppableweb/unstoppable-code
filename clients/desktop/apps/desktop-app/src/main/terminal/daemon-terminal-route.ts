import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { isAbsolute, relative, sep } from 'node:path';
import type { CanopyClientStreamFrame } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import { readFilesystemScope } from '@canopy/core-runtime/node';
import {
  CORE_CLIENT_WINDOW_GRANTS,
  WORKER_TERMINAL_GRANTS,
  type CanopyCallerDescriptor,
  type CanopyWorkspaceScope,
  type WorkerTerminalAttachItem,
  type WorkerOperationReceiptGetResult,
  type WorkerTerminalListResult,
  type WorkerTerminalRestoreParams,
  WorkerTerminalRestoreParamsSchema,
} from '@canopy/protocol/canopy-core';
import { isSafePortableRelativePath } from '@canopy/protocol/safe-relative-path';
import type { TerminalKind, TerminalSession } from '@canopy/protocol/terminal';
import { logMainProcessWarn } from '../lib/main-process-logging';
import {
  resolveWorktreeCwd,
  resolveWorktreeTargetIds,
} from '../lib/resolve-worktree';
import {
  daemonUnreachableReason,
  type ElectronDaemonSession,
} from '../canopy-runtime/electron-daemon-connection';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
  verifiedDaemonEndpoint,
} from '../canopy-runtime/electron-daemon-access';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import { getDaemonScopeResolver } from '../canopy-runtime/daemon-scope-resolver';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import { recordDaemonRoute } from '../canopy-runtime/daemon-route-telemetry';
import {
  RemoteTerminals,
  type RemoteTerminalFrame,
  type RemoteTerminalRecordAttribution,
  type RemoteTerminalRecreate,
  RemoteTerminalCallRefused,
  type RemoteTerminalTransport,
} from '@canopy/core-runtime/node/terminal';
import { DAEMON_TERMINAL_LIMIT } from './daemon-terminal-capacity';
import { daemonTerminalUnavailable } from './daemon-terminal-unavailable';
import { terminalPersistenceStore } from './persistence';
import { TerminalRecordAdmissionDeferred } from './record-admission';
import {
  keepsTerminalRecords,
  noteTerminalRecordSession,
} from './record-client';
import { terminalOutputDemand } from './output-demand';
import {
  createTerminalWindowAdmission,
  wireTerminalOutputDemand,
} from './window-admission';
import { createDesktopTerminalHost, workerTerminal } from './worker-terminal';

export { daemonTerminalUnavailable } from './daemon-terminal-unavailable';

export const DAEMON_TERMINAL_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

export interface DaemonTerminalRouteContext {
  readonly localWindow: boolean;
}

export interface DaemonTerminalRouteRequest {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly selectedRepoId?: string;
  readonly managedCommand?: unknown;
  readonly relativeCwd?: string;
}

export interface DaemonTerminalRouteInput {
  readonly platform: PlatformOperatingSystem | null;
  readonly context: DaemonTerminalRouteContext | undefined;
  readonly request: DaemonTerminalRouteRequest;
  readonly daemonLatched: boolean;
  readonly daemonTerminals: number;
}

export { DAEMON_TERMINAL_LIMIT };

export function daemonTerminalRouteExclusion(
  input: DaemonTerminalRouteInput,
):
  | 'platform'
  | 'caller'
  | 'managed'
  | 'relative_cwd'
  | 'latched'
  | 'capacity'
  | null {
  const { platform, context, request } = input;
  if (platform === null || !DAEMON_TERMINAL_PLATFORMS[platform])
    return 'platform';
  if (context?.localWindow !== true) return 'caller';
  if (request.managedCommand !== undefined) return 'managed';
  if (request.relativeCwd !== undefined && request.relativeCwd !== '')
    return 'relative_cwd';
  if (input.daemonLatched) return 'latched';
  if (input.daemonTerminals >= DAEMON_TERMINAL_LIMIT) return 'capacity';
  return null;
}

export interface DaemonTerminalTarget {
  readonly scope: CanopyWorkspaceScope;
  readonly cwdRootId: string;
  readonly rootPath: string;
}

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

async function canonical(path: string): Promise<string | null> {
  try {
    return await realpath(path);
  } catch {
    return null;
  }
}

async function resolveTarget(
  request: DaemonTerminalRouteRequest,
  onHostSetupFailure: 'refuse' | 'in_process',
): Promise<DaemonTerminalTarget | null> {
  const ids = resolveWorktreeTargetIds(request.projectId, request.worktreeId);
  if (!ids) return null;
  const rootPath = resolveWorktreeCwd(
    request.projectId,
    request.worktreeId,
    request.selectedRepoId,
  );
  const wanted = await canonical(rootPath);
  if (wanted === null) return null;
  const scope = { workspaceId: ids.projectId, worktreeId: ids.worktreeId };
  let resolveScope: Awaited<ReturnType<typeof getDaemonScopeResolver>>;
  try {
    resolveScope = await getDaemonScopeResolver();
  } catch {
    if (onHostSetupFailure === 'in_process') return null;
    getElectronDaemonHealth().noteFallback('terminals', 'host_unavailable');
    recordDaemonRoute('terminals', 'unreachable');
    throw daemonTerminalUnavailable('host_unavailable');
  }
  try {
    const cwdRootId = await catalogRootId(scope, resolveScope, wanted);
    return cwdRootId === null ? null : { scope, cwdRootId, rootPath };
  } catch {
    return null;
  }
}

async function catalogRootId(
  scope: CanopyWorkspaceScope,
  resolveScope: Awaited<ReturnType<typeof getDaemonScopeResolver>>,
  wanted: string,
): Promise<string | null> {
  const catalog = await readFilesystemScope(
    scope,
    await resolveScope(scope, 'roots'),
    'roots',
  );
  for (const root of catalog.roots) {
    if (root.kind === 'attachments') continue;
    if ((await canonical(root.absolutePath)) === wanted) return root.id;
  }
  return null;
}

export async function checkDaemonLaunchFolder(
  chat: { readonly projectId: string; readonly worktreeId: string },
  cwd: string,
): Promise<'named' | 'other' | 'missing' | 'unreadable'> {
  const ids = resolveWorktreeTargetIds(chat.projectId, chat.worktreeId);
  if (!ids) return 'other';
  const resolveScope = await getDaemonScopeResolver().catch((): never => {
    throw daemonTerminalUnavailable('host_unavailable');
  });
  try {
    const wanted = await canonical(cwd);
    const rootId = await catalogRootId(
      { workspaceId: ids.projectId, worktreeId: ids.worktreeId },
      resolveScope,
      wanted ?? '',
    );
    if (rootId !== null) return 'named';
    return wanted === null ? 'missing' : 'other';
  } catch {
    return 'unreadable';
  }
}

const TERMINAL_DAEMON_OUTCOME_UNKNOWN_CODE =
  'worker.terminal.daemonOutcomeUnknown';

class DaemonTerminalStartUnconfirmed extends Error {
  readonly failure: unknown;
  readonly revoke: LostTerminalCreate | undefined;

  constructor(failure: unknown, revoke?: LostTerminalCreate) {
    super(
      'The background service connection was lost after a terminal start was sent.',
    );
    this.name = 'DaemonTerminalStartUnconfirmed';
    this.failure = failure;
    this.revoke = revoke;
  }
}

function daemonTerminalOutcomeUnknown(failure: unknown): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'unavailable',
      code: TERMINAL_DAEMON_OUTCOME_UNKNOWN_CODE,
      message:
        'The background service stopped responding after this terminal was sent to it. It may still start.',
      details: { reason: 'connection_lost', effects: 'unknown' },
      retry: { kind: 'never' },
    },
    failure,
  );
}

async function sendTerminalStart<Result>(
  session: ElectronDaemonClient,
  send: () => Promise<Result>,
  revoke?: LostTerminalCreate,
): Promise<Result> {
  const live = !session.signal.aborted;
  try {
    return await send();
  } catch (error) {
    throw live && session.signal.aborted
      ? new DaemonTerminalStartUnconfirmed(error, revoke)
      : error;
  }
}

export async function selectDaemonTerminalTarget(
  request: DaemonTerminalRouteRequest,
  context: DaemonTerminalRouteContext | undefined,
): Promise<DaemonTerminalTarget | null> {
  const health = getElectronDaemonHealth();
  const exclusion = daemonTerminalRouteExclusion({
    platform: hostPlatform(),
    context,
    request,
    daemonLatched: health.isLatched(),
    daemonTerminals: workerTerminal.daemonTerminals?.count() ?? 0,
  });
  if (exclusion !== null) {
    recordDaemonRoute('terminals', exclusion);
    if (exclusion === 'latched') throw daemonTerminalUnavailable('latched');
    return null;
  }
  const target = await resolveTarget(request, 'refuse');
  if (!target) recordDaemonRoute('terminals', 'root');
  return target;
}

export const DAEMON_MANAGED_TERMINAL_KINDS: ReadonlySet<TerminalKind> =
  new Set<TerminalKind>(['claude-code', 'claude-worker']);

export interface DaemonManagedTerminalRouteRequest {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly selectedRepoId?: string;
  readonly relativeCwd?: string;
  readonly cwd: string;
  readonly managedKind: TerminalKind;
  readonly reachedDaemon?: boolean;
  readonly holdsSlot?: boolean;
}

export interface DaemonManagedTerminalRouteInput {
  readonly platform: PlatformOperatingSystem | null;
  readonly request: DaemonManagedTerminalRouteRequest;
  readonly daemonLatched: boolean;
  readonly daemonTerminals: number;
}

function daemonManagedTerminalRouteExclusion(
  input: DaemonManagedTerminalRouteInput,
):
  | 'platform'
  | 'managed_kind'
  | 'relative_cwd'
  | 'latched'
  | 'capacity'
  | null {
  const { platform, request } = input;
  if (platform === null || !DAEMON_TERMINAL_PLATFORMS[platform])
    return 'platform';
  if (!DAEMON_MANAGED_TERMINAL_KINDS.has(request.managedKind))
    return 'managed_kind';
  if (request.relativeCwd !== undefined && request.relativeCwd !== '')
    return 'relative_cwd';
  if (input.daemonLatched) return 'latched';
  if (input.daemonTerminals >= DAEMON_TERMINAL_LIMIT) return 'capacity';
  return null;
}

export async function selectDaemonManagedTerminalTarget(
  request: DaemonManagedTerminalRouteRequest,
): Promise<DaemonTerminalTarget | null> {
  const health = getElectronDaemonHealth();
  const exclusion = daemonManagedTerminalRouteExclusion({
    platform: hostPlatform(),
    request,
    daemonLatched: request.reachedDaemon !== true && health.isLatched(),
    daemonTerminals: request.holdsSlot
      ? 0
      : (workerTerminal.daemonTerminals?.count() ?? 0),
  });
  if (exclusion !== null) {
    recordDaemonRoute('terminals', exclusion);
    return null;
  }
  const target = await resolveTarget(
    {
      projectId: request.projectId,
      worktreeId: request.worktreeId,
      selectedRepoId: request.selectedRepoId,
    },
    'in_process',
  );
  if (!target) {
    recordDaemonRoute('terminals', 'root');
    return null;
  }
  const cwd = await canonical(request.cwd);
  if (cwd !== null && cwd === (await canonical(target.rootPath))) return target;
  recordDaemonRoute('terminals', 'cwd');
  return null;
}

export function noteDaemonTerminalServed(): void {
  recordDaemonRoute('terminals', 'served');
}

const SWEEP_TIMEOUT_MS = 5_000;
const SWEEP_WARNING =
  'Could not sweep daemon Claude terminals; launching anyway.';
let sweep: Promise<void> | undefined;

class SweepCancelled extends Error {
  constructor() {
    super('The daemon terminal sweep ran out of time.');
    this.name = 'SweepCancelled';
  }
}

async function sweepOnce(cancelled: () => boolean): Promise<void> {
  const session = await client();
  let cursor: string | null = null;
  do {
    if (cancelled()) throw new SweepCancelled();
    const page: WorkerTerminalListResult = await session.query(
      'worker.terminal.list',
      {
        states: ['running'],
        pageSize: 500,
        ...(cursor ? { cursor } : {}),
      },
    );
    for (const item of page.items) {
      if (
        item.kind !== 'managed' ||
        workerTerminal.daemonTerminals?.has(item.terminalId)
      )
        continue;
      if (cancelled()) throw new SweepCancelled();
      try {
        await session.instruction('worker.terminal.kill', {
          scope: item.scope,
          terminalId: item.terminalId,
        });
      } catch (error) {
        if (errorCode(error) !== 'worker.terminal.notFound') throw error;
      }
    }
    cursor = page.nextCursor;
  } while (cursor !== null);
}

function bounded(
  work: (cancelled: () => boolean) => Promise<void>,
  ms: number,
): Promise<void> {
  let expired = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      expired = true;
      reject(new SweepCancelled());
    }, ms);
  });
  return Promise.race([work(() => expired), timeout]).finally(() =>
    clearTimeout(timer),
  );
}

export function sweepOrphanedDaemonManagedTerminals(): Promise<void> {
  if (sweep) return sweep;
  sweep = bounded(sweepOnce, SWEEP_TIMEOUT_MS).catch((error: unknown) => {
    logMainProcessWarn(SWEEP_WARNING, {
      reason: error instanceof SweepCancelled ? 'timeout' : errorName(error),
    });
  });
  return sweep;
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'error';
}

const CLEANUP_TIMEOUT_MS = 10_000;
const RECEIPT_SEAL = 'worker.operation.receipt.seal';
const RECEIPT_EPOCH_CHANGED = 'worker.operation.receipt.epochChanged';

async function withdrawLostCreate(
  create: LostTerminalCreate,
  cancelled: () => boolean,
): Promise<void> {
  if (cancelled()) throw new SweepCancelled();
  const session = await client();
  if (!session.manifest.has('operations', RECEIPT_SEAL)) return;
  let read: WorkerOperationReceiptGetResult;
  try {
    read = await session.instruction(RECEIPT_SEAL, {
      operation: 'worker.terminal.create',
      dispatchId: create.dispatchId,
      expectedEpoch: create.expectedEpoch,
    });
  } catch (error) {
    if (errorCode(error) === RECEIPT_EPOCH_CHANGED) return;
    throw error;
  }
  for (let wait = 50; read.receipt.state === 'running';) {
    await new Promise<void>((resolve) => setTimeout(resolve, wait));
    wait = Math.min(wait * 2, 400);
    if (cancelled()) throw new SweepCancelled();
    read = await session.query('worker.operation.receipt.get', {
      operation: 'worker.terminal.create',
      dispatchId: create.dispatchId,
    });
  }
  const { receipt } = read;
  if (receipt.state !== 'settled' || receipt.outcome.status !== 'completed')
    return;
  const terminalId = field(receipt.outcome.result, 'terminalId');
  if (typeof terminalId !== 'string') return;
  if (cancelled()) throw new SweepCancelled();
  try {
    await session.instruction('worker.terminal.kill', {
      ...(create.scope !== undefined && { scope: create.scope }),
      terminalId,
    });
  } catch (error) {
    if (errorCode(error) !== 'worker.terminal.notFound') throw error;
  }
}

function field(value: unknown, name: string): unknown {
  return typeof value === 'object' && value !== null
    ? Reflect.get(value, name)
    : undefined;
}
const unconfirmedManagedStarts = new Set<string>();
interface LostTerminalCreate {
  readonly dispatchId: string;
  readonly expectedEpoch: string;
  readonly scope?: CanopyWorkspaceScope;
}
const lostManagedCreates = new Map<string, LostTerminalCreate>();
const managedStartsInFlight = new Set<Promise<unknown>>();
let managedCleanup: Promise<void> | undefined;

function reportUnconfirmedStart(
  error: DaemonTerminalStartUnconfirmed,
): CanopyOperationError {
  getElectronDaemonHealth().noteFallback(
    'terminals',
    daemonUnreachableReason(error.failure) ?? 'connection_lost',
  );
  recordDaemonRoute('terminals', 'unreachable');
  return daemonTerminalOutcomeUnknown(error.failure);
}

export function managedStartKey(start: {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId?: string;
}): string {
  return JSON.stringify([
    start.projectId,
    start.worktreeId,
    start.chatId ?? null,
  ]);
}

function cleanUpUnconfirmedManagedStarts(): Promise<void> {
  managedCleanup ??= bounded(async (cancelled) => {
    await Promise.allSettled([...managedStartsInFlight]);
    const covered = [...unconfirmedManagedStarts];
    const lost = [...lostManagedCreates.values()];
    for (const create of lost) await withdrawLostCreate(create, cancelled);
    await sweepOnce(cancelled);
    for (const key of covered) unconfirmedManagedStarts.delete(key);
    for (const create of lost) lostManagedCreates.delete(create.dispatchId);
  }, CLEANUP_TIMEOUT_MS).finally(() => {
    managedCleanup = undefined;
  });
  return managedCleanup;
}

function managedCleanupFailed(failure: unknown): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'unavailable',
      code: TERMINAL_DAEMON_OUTCOME_UNKNOWN_CODE,
      message:
        'A terminal this chat started earlier may still be running in the background service, and it could not be stopped.',
      details: { reason: 'cleanup_failed', effects: 'unknown' },
      retry: { kind: 'never' },
    },
    failure,
  );
}

export async function prepareManagedStart(key: string): Promise<void> {
  if (!unconfirmedManagedStarts.has(key)) return;
  try {
    await cleanUpUnconfirmedManagedStarts();
  } catch (error) {
    const reason = daemonUnreachableReason(error);
    if (reason !== null) {
      getElectronDaemonHealth().noteFallback('terminals', reason);
      recordDaemonRoute('terminals', 'unreachable');
    }
    throw managedCleanupFailed(error);
  }
}

export async function trackManagedDaemonStart<Result>(
  key: string,
  create: () => Promise<Result>,
): Promise<Result> {
  while (managedCleanup) await managedCleanup.catch(() => undefined);
  const start = create();
  managedStartsInFlight.add(start);
  try {
    return await start;
  } catch (error) {
    if (error instanceof DaemonTerminalStartUnconfirmed) {
      unconfirmedManagedStarts.add(key);
      if (error.revoke)
        lostManagedCreates.set(error.revoke.dispatchId, error.revoke);
      throw reportUnconfirmedStart(error);
    }
    throw error;
  } finally {
    managedStartsInFlight.delete(start);
  }
}

export function fitsDaemonTerminalId(terminalId: string): boolean {
  return WorkerTerminalRestoreParamsSchema.shape.terminalId.safeParse(
    terminalId,
  ).success;
}

export function daemonRestoreDirectory(
  root: string,
  persisted: string,
): { readonly cwdRelativePath: string; readonly cwd: string } {
  const path = isAbsolute(persisted)
    ? relative(root, persisted).split(sep).join('/')
    : '';
  return isSafePortableRelativePath(path) && existsSync(persisted)
    ? { cwdRelativePath: path, cwd: persisted }
    : { cwdRelativePath: '', cwd: root };
}

export function noteDaemonTerminalFallback(
  error: unknown,
  route?: DaemonTerminalRouteContext,
): boolean {
  if (error instanceof TerminalRecordAdmissionDeferred) return true;
  if (error instanceof DaemonTerminalStartUnconfirmed)
    throw reportUnconfirmedStart(error);
  const reason = daemonUnreachableReason(error);
  if (reason !== null) {
    getElectronDaemonHealth().noteFallback('terminals', reason);
    recordDaemonRoute('terminals', 'unreachable');
    if (route?.localWindow === true) throw daemonTerminalUnavailable(reason);
    return true;
  }
  const { kind, retry } = errorPayload(error);
  if (kind !== 'unavailable' || retry !== 'never') {
    recordDaemonRoute('terminals', 'refused');
    return false;
  }
  logMainProcessWarn('Daemon terminal host unavailable; opening in process.');
  recordDaemonRoute('terminals', 'host_unavailable');
  return true;
}

function errorCode(error: unknown): unknown {
  const payload: unknown =
    typeof error === 'object' && error !== null
      ? Reflect.get(error, 'payload')
      : undefined;
  return typeof payload === 'object' && payload !== null
    ? Reflect.get(payload, 'code')
    : undefined;
}

function errorPayload(error: unknown): { kind: unknown; retry: unknown } {
  const field = (value: unknown, name: string): unknown =>
    typeof value === 'object' && value !== null
      ? Reflect.get(value, name)
      : undefined;
  const payload = field(error, 'payload');
  return {
    kind: field(payload, 'kind'),
    retry: field(field(payload, 'retry'), 'kind'),
  };
}

const owner = new AbortController();

export function daemonTerminalSession(): Promise<ElectronDaemonClient> {
  return client();
}

async function session(): Promise<ElectronDaemonSession<ElectronDaemonClient>> {
  getElectronDaemonHealth().setConsumerEnabled('terminals', true);
  const { authorityId } = await getElectronDaemonFilesContext();
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:terminals',
    authorityId,
    interfaceKind: 'desktop',
    grants: [
      WORKER_TERMINAL_GRANTS.read,
      WORKER_TERMINAL_GRANTS.write,
      CORE_CLIENT_WINDOW_GRANTS.issue,
    ],
  };
  const opened = await getElectronDaemonConnections().get(caller, owner.signal);
  noteTerminalRecordSession(opened.client);
  return opened;
}

async function client(): Promise<ElectronDaemonClient> {
  return (await session()).client;
}

async function sendable(
  canSend?: () => boolean,
): Promise<ElectronDaemonClient> {
  const opened = await client();
  if (canSend?.() === false) throw new RemoteTerminalCallRefused();
  return opened;
}

const outputDemandWiring = wireTerminalOutputDemand(
  () => terminalWindowAdmission,
  terminalOutputDemand,
);

export const terminalWindowAdmission = createTerminalWindowAdmission({
  session,
  latched: () => getElectronDaemonHealth().isLatched(),
  endpointOf: verifiedDaemonEndpoint,
  terminal: (terminalId) => {
    const daemon = workerTerminal.daemonTerminals;
    const terminal = daemon?.get(terminalId);
    const scope = daemon?.scopeOf(terminalId);
    return terminal && scope ? { scope, session: terminal } : null;
  },
  createId: randomUUID,
  log: (message, details): void => logMainProcessWarn(message, details),
  granting: outputDemandWiring.granting,
  windowReset: outputDemandWiring.windowReset,
});

export interface DaemonRestoreSession {
  readonly signal: AbortSignal | null;
  readonly records: boolean;
}

export async function negotiateDaemonRestore(): Promise<DaemonRestoreSession> {
  if (getElectronDaemonHealth().isLatched())
    return { signal: null, records: false };
  try {
    const session = await client();
    return { signal: session.signal, records: keepsTerminalRecords(session) };
  } catch {
    return { signal: null, records: false };
  }
}

const restoreSessions = new Map<string, DaemonRestoreSession>();

export async function recreateDaemonTerminal(
  bound: DaemonRestoreSession,
  request: RemoteTerminalRecreate,
): Promise<TerminalSession> {
  const own = !restoreSessions.has(request.terminalId);
  if (own) restoreSessions.set(request.terminalId, bound);
  try {
    return await getDaemonTerminals().recreate(request);
  } finally {
    if (own) restoreSessions.delete(request.terminalId);
  }
}

function admitRestore(
  params: WorkerTerminalRestoreParams,
  session: ElectronDaemonClient,
): void {
  const bound = restoreSessions.get(params.terminalId);
  if (!bound || params.restoreMode !== 'recreate_if_exited') return;
  const record = params.historyFrom === 'record';
  if (
    record !== bound.records ||
    (record && (session.signal !== bound.signal || session.signal.aborted))
  )
    throw new TerminalRecordAdmissionDeferred();
}

function frameOf(
  frame: CanopyClientStreamFrame<WorkerTerminalAttachItem, unknown>,
): RemoteTerminalFrame {
  return frame.kind === 'item'
    ? { kind: 'item', item: frame.item }
    : { kind: 'end', outcome: frame.outcome, error: frame.error };
}

const transport: RemoteTerminalTransport = {
  create: async (params) => {
    const session = await client();
    if (params.revision !== undefined && !keepsTerminalRecords(session))
      throw new TerminalRecordAdmissionDeferred();
    if (params.kind !== 'managed')
      return sendTerminalStart(session, () =>
        session.instruction('worker.terminal.create', params),
      );
    const dispatchId = randomUUID();
    return sendTerminalStart(
      session,
      () =>
        session.instruction('worker.terminal.create', {
          ...params,
          _meta: { ...params._meta, dispatchId },
        }),
      {
        dispatchId,
        expectedEpoch: session.identity.daemonEpoch,
        ...(params.scope !== undefined && { scope: params.scope }),
      },
    );
  },
  restore: async (params) => {
    const session = await client();
    admitRestore(params, session);
    if (params.restoreMode !== 'recreate_if_exited')
      return session.instruction('worker.terminal.restore', params);
    terminalWindowAdmission.revokeTerminal(params.terminalId);
    return sendTerminalStart(session, () =>
      session.instruction('worker.terminal.restore', params),
    );
  },
  write: async (params, canSend) =>
    (await sendable(canSend)).instruction('worker.terminal.write', params),
  resize: async (params, canSend) =>
    (await sendable(canSend)).instruction('worker.terminal.resize', params),
  kill: async (params, canSend) => {
    if (!canSend) terminalWindowAdmission.revokeTerminal(params.terminalId);
    const session = await sendable(canSend);
    if (canSend) terminalWindowAdmission.revokeTerminal(params.terminalId);
    return session.instruction('worker.terminal.kill', params);
  },
  release: async (params) => {
    terminalWindowAdmission.revokeTerminal(params.terminalId);
    return (await client()).instruction('worker.terminal.release', params);
  },
  attach: async (params, onFrame) => {
    const session = await client();
    const handle = await session.openStream('worker.terminal.attach', params);
    let ended = false;
    const end = (): void => {
      if (ended) return;
      ended = true;
      onFrame({ kind: 'end', outcome: 'error', error: null });
    };
    session.signal.addEventListener('abort', end, { once: true });
    const unsubscribe = handle.onFrame((frame) => {
      if (ended) return;
      if (frame.kind === 'end') {
        ended = true;
        session.signal.removeEventListener('abort', end);
      }
      onFrame(frameOf(frame));
    });
    return {
      close: () => {
        ended = true;
        session.signal.removeEventListener('abort', end);
        unsubscribe();
        handle.close();
      },
    };
  },
  events: async (params, onFrame) => {
    const session = await client();
    if (!session.manifest.has('streams', 'worker.terminal.events')) return null;
    const handle = await session.openStream('worker.terminal.events', params);
    let ended = false;
    const end = (): void => {
      if (ended) return;
      ended = true;
      onFrame({ kind: 'end', outcome: 'error', error: null });
    };
    session.signal.addEventListener('abort', end, { once: true });
    const unsubscribe = handle.onFrame((frame) => {
      if (ended) return;
      if (frame.kind === 'end') {
        ended = true;
        session.signal.removeEventListener('abort', end);
        onFrame({ kind: 'end', outcome: frame.outcome, error: frame.error });
        return;
      }
      onFrame({ kind: 'item', item: frame.item });
    });
    return {
      close: () => {
        ended = true;
        session.signal.removeEventListener('abort', end);
        unsubscribe();
        handle.close();
      },
    };
  },
};

export const daemonTerminalOutputDemand = {
  wantsOutput: (terminalId: string): boolean =>
    terminalOutputDemand.wants(terminalId, outputDemandWiring.readsDirectly),
  connect: (daemon: RemoteTerminals): (() => void) =>
    terminalOutputDemand.onChange((terminalId) => {
      daemon.outputDemandChanged(terminalId);
    }),
};

export interface TerminalDaemonRoute {
  selectDaemonTerminalTarget: typeof selectDaemonTerminalTarget;
  getDaemonTerminals: typeof getDaemonTerminals;
  noteDaemonTerminalServed: typeof noteDaemonTerminalServed;
  noteDaemonTerminalFallback: typeof noteDaemonTerminalFallback;
  fitsDaemonTerminalId: typeof fitsDaemonTerminalId;
  daemonRestoreDirectory: typeof daemonRestoreDirectory;
  negotiateDaemonRestore: typeof negotiateDaemonRestore;
  recreateDaemonTerminal: typeof recreateDaemonTerminal;
  selectDaemonManagedTerminalTarget: typeof selectDaemonManagedTerminalTarget;
  sweepOrphanedDaemonManagedTerminals: typeof sweepOrphanedDaemonManagedTerminals;
  managedStartKey: typeof managedStartKey;
  prepareManagedStart: typeof prepareManagedStart;
  trackManagedDaemonStart: typeof trackManagedDaemonStart;
  terminalWindowAdmission: typeof terminalWindowAdmission;
  daemonTerminalSession: typeof daemonTerminalSession;
}

export function createTerminalDaemonRoute(): TerminalDaemonRoute | null {
  const platform = hostPlatform();
  if (platform === null || !DAEMON_TERMINAL_PLATFORMS[platform]) return null;
  return {
    selectDaemonTerminalTarget,
    getDaemonTerminals,
    noteDaemonTerminalServed,
    noteDaemonTerminalFallback,
    fitsDaemonTerminalId,
    daemonRestoreDirectory,
    negotiateDaemonRestore,
    recreateDaemonTerminal,
    selectDaemonManagedTerminalTarget,
    sweepOrphanedDaemonManagedTerminals,
    managedStartKey,
    prepareManagedStart,
    trackManagedDaemonStart,
    terminalWindowAdmission,
    daemonTerminalSession,
  };
}

export function getDaemonTerminals(): RemoteTerminals {
  const existing = workerTerminal.daemonTerminals;
  if (existing) return existing;
  const host = createDesktopTerminalHost();
  const daemon = new RemoteTerminals({
    transport,
    persistence: terminalPersistenceStore,
    recordAttribution: async ({
      projectId,
      worktreeId,
    }): Promise<RemoteTerminalRecordAttribution | null> => {
      try {
        if (!keepsTerminalRecords(await client())) return null;
      } catch {
        return null;
      }
      return {
        client: await terminalPersistenceStore.recordClientFor(
          projectId,
          worktreeId,
        ),
        persistence: terminalPersistenceStore.recordedTerminals,
      };
    },
    resources: host.resources,
    emit: (event): void => {
      if (event.type === 'exit')
        terminalWindowAdmission.revokeTerminal(event.payload.terminalId);
      workerTerminal.emit(event);
    },
    log: (message, details): void => logMainProcessWarn(message, details),
    createIdempotencyKey: randomUUID,
    wantsOutput: daemonTerminalOutputDemand.wantsOutput,
  });
  daemonTerminalOutputDemand.connect(daemon);
  workerTerminal.useDaemonTerminals(daemon);
  return daemon;
}
