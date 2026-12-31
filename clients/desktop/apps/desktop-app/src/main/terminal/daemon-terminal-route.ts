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
import type { BackgroundServiceUnreachableReason } from '@canopy/desktop-shared/lib/background-service-status';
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

/**
 * Routing of renderer terminals to the daemon's terminal host (CAN-5088),
 * used by eligible local main and App Advisor windows. Only the renderer
 * terminal IPC handlers pass a route context, so Portal, script, Claude and
 * every other caller keep the in-process engine. The placement is decided
 * once, before any daemon contact, without a Labs or feature-flag gate.
 * Terminals already placed keep running where they are.
 */

/** Which hosts may place terminals in the daemon. Windows since CAN-5091. */
export const DAEMON_TERMINAL_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

/** Set only by the renderer terminal IPC handlers, from the trusted event. */
export interface DaemonTerminalRouteContext {
  /**
   * The sender is one of this app's own windows, not the remote-control
   * bridge a paired controller drives.
   */
  readonly localWindow: boolean;
}

/** The parts of a renderer terminal request that decide its placement. */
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
  /** Main's record says the daemon cannot be reached right now. */
  readonly daemonLatched: boolean;
  readonly daemonTerminals: number;
}

/**
 * The daemon's terminal host serves at most 48 terminals; main keeps one
 * attachment to each, leaving the rest of the binding's streams to others.
 */
export const DAEMON_TERMINAL_LIMIT = 48;

/**
 * Whether a renderer terminal may be placed in the daemon, as code. `false`
 * keeps the in-process engine. Managed or relative-directory terminals are
 * script actions (CAN-5087).
 */
export function isDaemonTerminalRouteEligible(
  input: DaemonTerminalRouteInput,
): boolean {
  return daemonTerminalRouteExclusion(input) === null;
}

/** Why a renderer terminal stays in process, or `null` when it may go to the daemon. */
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

/** Where a selected terminal starts, in the daemon's terms. */
export interface DaemonTerminalTarget {
  readonly scope: CanopyWorkspaceScope;
  readonly cwdRootId: string;
  /** The worktree directory both sides resolve the root to. */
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

/**
 * The catalog root the daemon resolves to the directory the in-process
 * engine would start in, read from the same tracking records the daemon
 * reads. `null` when none matches: the terminal stays in process.
 *
 * `onHostSetupFailure` `refuse` (a local window's shell, CAN-9913 PR 7.11f):
 * when main cannot set up its daemon host (the outage main's health records as
 * unreachable `host_unavailable`), the shell is refused rather than opened in
 * process. `in_process` keeps the managed launch's fallback unchanged.
 */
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
    const catalog = await readFilesystemScope(
      scope,
      await resolveScope(scope, 'roots'),
      'roots',
    );
    for (const root of catalog.roots) {
      if (root.kind === 'attachments') continue;
      if ((await canonical(root.absolutePath)) === wanted)
        return { scope, cwdRootId: root.id, rootPath };
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Main's own refusal of a window's terminal while the daemon is latched or
 * unreachable (CAN-9913 PR 7.11f, Ruling 17:00 option b). It never crosses the
 * wire; the IPC boundary presents it as
 * `external.background_service_unavailable`.
 */
export const TERMINAL_DAEMON_UNAVAILABLE_CODE =
  'worker.terminal.daemonUnavailable';

/**
 * No terminal was started: a window's terminal is refused rather than opened
 * in process, and the same request may be sent again.
 */
export function daemonTerminalUnavailable(
  reason: BackgroundServiceUnreachableReason | 'latched',
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    code: TERMINAL_DAEMON_UNAVAILABLE_CODE,
    message: 'The background service is unavailable. Try again.',
    details: { reason, effects: 'none' },
    retry: { kind: 'same_request' },
  });
}

/**
 * A terminal start the daemon may have run: it was sent on a live session
 * whose connection was lost before the reply (CAN-10135). Presented as
 * `external.background_service_unavailable`, whose restart also runs the
 * orphan sweep that removes a terminal the daemon started late.
 */
const TERMINAL_DAEMON_OUTCOME_UNKNOWN_CODE =
  'worker.terminal.daemonOutcomeUnknown';

/**
 * A create or recreate sent on a live daemon session that lost its
 * connection before the reply: the daemon may still start it, so it never
 * opens in process too (CAN-10135). One per call, never the session's shared
 * lifetime reason, which calls refused before sending also receive.
 */
class DaemonTerminalStartUnconfirmed extends Error {
  /** The call's own failure, as the session reported it. */
  readonly failure: unknown;
  /** The lost create's dispatch tag, to withdraw it (CAN-10140). */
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

/**
 * Sends a terminal start; a call that left on a live session and failed once
 * that session's connection was lost has an unknown outcome (CAN-10135).
 */
async function sendTerminalStart<Result>(
  session: ElectronDaemonClient,
  send: () => Promise<Result>,
  revoke?: LostTerminalCreate,
): Promise<Result> {
  // Dispatched on a live session; a refusal before the send that still sees
  // the signal abort is reported unknown too, the safe direction.
  const live = !session.signal.aborted;
  try {
    return await send();
  } catch (error) {
    throw live && session.signal.aborted
      ? new DaemonTerminalStartUnconfirmed(error, revoke)
      : error;
  }
}

/**
 * The daemon placement for a renderer terminal, or `null` to keep it in
 * process. Reads only local state; the daemon is contacted afterwards. A
 * local window's terminal that would go to the daemon but finds it latched,
 * or whose daemon host cannot be set up, fails closed with
 * `daemonTerminalUnavailable` (CAN-9913 PR 7.11f); every other exclusion
 * still keeps the terminal in process. The latch is checked before capacity
 * and the catalog root, so a latched daemon refuses even a shell those would
 * have kept in process.
 */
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
  // No exclusion: a local window's shell, so a host setup failure refuses it.
  const target = await resolveTarget(request, 'refuse');
  if (!target) recordDaemonRoute('terminals', 'root');
  return target;
}

/** The managed kinds main places in the daemon terminal host (CAN-5097). */
export const DAEMON_MANAGED_TERMINAL_KINDS: ReadonlySet<TerminalKind> =
  new Set<TerminalKind>(['claude-code', 'claude-worker']);

export interface DaemonManagedTerminalRouteRequest {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly selectedRepoId?: string;
  readonly relativeCwd?: string;
  /** The directory the managed command starts in, as its trusted caller resolved it. */
  readonly cwd: string;
  readonly managedKind: TerminalKind;
  /** The launch came from the Remote Control bridge. */
  readonly fromRemoteBridge: boolean;
}

export interface DaemonManagedTerminalRouteInput {
  readonly platform: PlatformOperatingSystem | null;
  readonly request: DaemonManagedTerminalRouteRequest;
  readonly daemonLatched: boolean;
  readonly daemonTerminals: number;
}

/** Whether a managed Claude terminal may be placed in the daemon, as code (CAN-5097 D4). */
export function isDaemonManagedTerminalRouteEligible(
  input: DaemonManagedTerminalRouteInput,
): boolean {
  return daemonManagedTerminalRouteExclusion(input) === null;
}

/** Why a managed Claude terminal stays in process, or `null` when it may go to the daemon. */
export function daemonManagedTerminalRouteExclusion(
  input: DaemonManagedTerminalRouteInput,
):
  | 'platform'
  | 'managed_kind'
  | 'remote_bridge'
  | 'relative_cwd'
  | 'latched'
  | 'capacity'
  | null {
  const { platform, request } = input;
  if (platform === null || !DAEMON_TERMINAL_PLATFORMS[platform])
    return 'platform';
  if (!DAEMON_MANAGED_TERMINAL_KINDS.has(request.managedKind))
    return 'managed_kind';
  if (request.fromRemoteBridge) return 'remote_bridge';
  if (request.relativeCwd !== undefined && request.relativeCwd !== '')
    return 'relative_cwd';
  if (input.daemonLatched) return 'latched';
  if (input.daemonTerminals >= DAEMON_TERMINAL_LIMIT) return 'capacity';
  return null;
}

/** The daemon placement for a managed Claude terminal, or `null` to keep it in process. */
export async function selectDaemonManagedTerminalTarget(
  request: DaemonManagedTerminalRouteRequest,
): Promise<DaemonTerminalTarget | null> {
  const health = getElectronDaemonHealth();
  const exclusion = daemonManagedTerminalRouteExclusion({
    platform: hostPlatform(),
    request,
    daemonLatched: health.isLatched(),
    daemonTerminals: workerTerminal.daemonTerminals?.count() ?? 0,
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

/** A selected terminal started in the daemon (CAN-5093 field evidence). */
export function noteDaemonTerminalServed(): void {
  recordDaemonRoute('terminals', 'served');
}

const SWEEP_TIMEOUT_MS = 5_000;
const SWEEP_WARNING =
  'Could not sweep daemon Claude terminals; launching anyway.';
let sweep: Promise<void> | undefined;

/** A sweep stopped by its caller's bound before it listed or killed more. */
class SweepCancelled extends Error {
  constructor() {
    super('The daemon terminal sweep ran out of time.');
    this.name = 'SweepCancelled';
  }
}

/**
 * Kills every running managed daemon terminal this process does not mirror.
 * `cancelled` is read before each list and each kill, so a sweep whose bound
 * expired sends nothing more (CAN-10139); a kill names an id another create
 * can never take, and `notFound` counts as killed.
 */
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

/** Runs `work` until it settles or `ms` pass; past the bound it is cancelled. */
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

/**
 * Kills managed daemon terminals this main process does not mirror: Claude
 * CLIs left by a main process that ended without quitting (CAN-5097 D9).
 * Runs once per process; never rejects. Past its bound it stops before its
 * next list or kill, since creates no longer wait for it; what it did not
 * reach waits for the next app start (CAN-10139).
 */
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

/**
 * Seals a lost create's tag, so the daemon refuses it if it has not read it
 * yet; if it already started it, waits until it settles and kills its
 * terminal (CAN-10140). The seal and the worker's start check run on one
 * worker without a turn between them, so one of the two always holds. A
 * daemon without the seal, a restarted one (`epochChanged`, whose buffered
 * create died with it) and a forgotten receipt leave it to the sweep.
 */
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
  for (let wait = 50; read.receipt.state === 'running'; ) {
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
/** Chats whose managed start was sent and then lost (CAN-10139). */
const unconfirmedManagedStarts = new Set<string>();
/** A create sent and then lost: its dispatch tag and the run it went to. */
interface LostTerminalCreate {
  readonly dispatchId: string;
  readonly expectedEpoch: string;
  readonly scope?: CanopyWorkspaceScope;
}
/** The lost managed creates, which a cleanup withdraws (CAN-10140). */
const lostManagedCreates = new Map<string, LostTerminalCreate>();
/** Managed daemon creates in flight, which a cleanup waits for. */
const managedStartsInFlight = new Set<Promise<unknown>>();
/** The running cleanup; no managed daemon create starts while it runs. */
let managedCleanup: Promise<void> | undefined;

/** The chat a managed start belongs to, for its lost-start cleanup. */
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

/**
 * Waits for every managed daemon create in flight, so each is mirrored or
 * failed, then kills what the lost starts may have left (CAN-10139). Only a
 * complete sweep clears the chats it covered. Shared by concurrent callers.
 *
 * First it withdraws each lost create, so the daemon refuses one it reads
 * only after the sweep's list, and one it started is killed (CAN-10140).
 */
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

/**
 * Before a managed start, wherever it is placed: a chat whose earlier start
 * was sent and then lost first has what that start left in the daemon killed,
 * so a retry never runs beside it (CAN-10139). Refuses the start, never
 * opening it anywhere, when that cleanup cannot finish.
 */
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

/**
 * Sends a managed daemon create once no cleanup is running, and records its
 * chat as unconfirmed when it was sent and then lost (CAN-10139).
 */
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
    }
    throw error;
  } finally {
    managedStartsInFlight.delete(start);
  }
}

/** Test seam: forget that the sweep ran. */
export function resetDaemonManagedTerminalSweepForTests(): void {
  sweep = undefined;
}

/**
 * Whether the daemon's live terminal operations can carry this id. Imported
 * legacy ids were never bounded; one past the bound restores in process,
 * which takes any id, instead of a restore the daemon refuses (CAN-8025).
 */
export function fitsDaemonTerminalId(terminalId: string): boolean {
  return WorkerTerminalRestoreParamsSchema.shape.terminalId.safeParse(
    terminalId,
  ).success;
}

/**
 * A restored terminal's directory, as the engine picks it: its persisted
 * directory while that still exists inside the root, otherwise the root.
 */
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

/**
 * Whether a daemon call failed because the daemon could not be reached, so
 * the terminal opens in process instead (shown as the background service
 * warning), or because a reached daemon could not start its terminal host
 * (an install without the host entry beside it). Any other refusal from a
 * reached daemon is not. A local window's terminal (`route.localWindow`)
 * never opens in process on an unreachable daemon: it throws
 * `daemonTerminalUnavailable` instead (CAN-9913 PR 7.11f). A start sent on a
 * live session that then lost its connection never opens in process for any
 * caller, managed launches included: it throws
 * `worker.terminal.daemonOutcomeUnknown` (CAN-10135).
 */
export function noteDaemonTerminalFallback(
  error: unknown,
  route?: DaemonTerminalRouteContext,
): boolean {
  // Custody was deferred before create/recreate dispatch, not a daemon failure.
  if (error instanceof TerminalRecordAdmissionDeferred) return true;
  // Sent, then the connection was lost: the daemon may still start it, so
  // nothing opens in process, for any caller (CAN-10135).
  if (error instanceof DaemonTerminalStartUnconfirmed) {
    getElectronDaemonHealth().noteFallback(
      'terminals',
      daemonUnreachableReason(error.failure) ?? 'connection_lost',
    );
    recordDaemonRoute('terminals', 'unreachable');
    throw daemonTerminalOutcomeUnknown(error.failure);
  }
  const reason = daemonUnreachableReason(error);
  if (reason !== null) {
    getElectronDaemonHealth().noteFallback('terminals', reason);
    recordDaemonRoute('terminals', 'unreachable');
    if (route?.localWindow === true) throw daemonTerminalUnavailable(reason);
    return true;
  }
  // Only the worker's definitive refusal: an `unavailable` the client may
  // retry with its key has an unknown outcome, and the daemon may already
  // hold that terminal.
  const { kind, retry } = errorPayload(error);
  if (kind !== 'unavailable' || retry !== 'never') {
    // A reached daemon refused it; the caller propagates the refusal.
    recordDaemonRoute('terminals', 'refused');
    return false;
  }
  // The daemon itself is reachable, so its health and Files reads stay as
  // they are; only this terminal opens in process.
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

/** Main's terminal session with the daemon, for the record client (CAN-7051). */
export function daemonTerminalSession(): Promise<ElectronDaemonClient> {
  return client();
}

/**
 * Main's own terminal session with the daemon, for every daemon terminal,
 * under the verified local authority the daemon serves. Windows are admitted
 * on its lease (CAN-8068).
 */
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

/** The client, once open, for a call its caller may still send (CAN-9030). */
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

/** Main's admission of its own windows to the daemon terminals it mirrors. */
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

/**
 * The history source a restore chose on one negotiated session (CAN-7279):
 * that session's record, or else main's legacy snapshot.
 */
export interface DaemonRestoreSession {
  readonly signal: AbortSignal | null;
  readonly records: boolean;
}

/** Never throws: an unreachable or latched daemon chooses the snapshot. */
export async function negotiateDaemonRestore(): Promise<DaemonRestoreSession> {
  // A latched daemon is not contacted: the restore would respawn it.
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

/**
 * Recreates a persisted shell on the history source its caller prepared. A
 * session change that would serve the other source, or a record not drained
 * on the dispatching session, defers it before dispatch.
 */
export async function recreateDaemonTerminal(
  bound: DaemonRestoreSession,
  request: RemoteTerminalRecreate,
): Promise<TerminalSession> {
  // A concurrent caller joins the first one's restore, and so its binding.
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
  // The snapshot is main's own state, valid on any session.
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
    // Attribution awaited on an earlier session; a legacy successor rejects
    // the record fields, so the create opens in process instead.
    if (params.revision !== undefined && !keepsTerminalRecords(session))
      throw new TerminalRecordAdmissionDeferred();
    // A managed create, the only kind a lost start's cleanup covers, gets a
    // fresh tag main never resends, so a later session can seal it
    // (CAN-10140). Other creates spend none of the peer's tag budget.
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
    // A grant would otherwise survive a recreate under the same id (CAN-8039).
    // A live reattach keeps the process, so every window keeps its grant.
    if (params.restoreMode !== 'recreate_if_exited')
      return session.instruction('worker.terminal.restore', params);
    terminalWindowAdmission.revokeTerminal(params.terminalId);
    // Only a recreate starts a process; a live reattach only resizes.
    return sendTerminalStart(session, () =>
      session.instruction('worker.terminal.restore', params),
    );
  },
  write: async (params, canSend) =>
    (await sendable(canSend)).instruction('worker.terminal.write', params),
  resize: async (params, canSend) =>
    (await sendable(canSend)).instruction('worker.terminal.resize', params),
  kill: async (params, canSend) => {
    // A local close's grant goes at once, even when the client can't open,
    // as during lease recovery; a paired close's once it may still go.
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
    // A dropped connection ends the stream without an end frame.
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
  // Main's terminal status (CAN-8071); an older daemon reports it on attach.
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

/**
 * Main reads a daemon terminal's bytes only on demand (CAN-8072): for
 * Remote Control, or a local window main relays it to.
 */
export const daemonTerminalOutputDemand = {
  wantsOutput: (terminalId: string): boolean =>
    terminalOutputDemand.wants(terminalId, outputDemandWiring.readsDirectly),
  connect: (daemon: RemoteTerminals): (() => void) =>
    terminalOutputDemand.onChange((terminalId) => {
      daemon.outputDemandChanged(terminalId);
    }),
};

/**
 * The terminal daemon route gateway returned by the Lane 7 seam (CAN-9913).
 * Each field is a function or constant already owned by this module; callers
 * that resolve the gateway through `getDaemonDomainRoute(DAEMON_DOMAIN_IDS.terminal)`
 * avoid a dynamic import while getting the same per-module singletons.
 */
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

/**
 * Returns the terminal daemon route gateway when this platform routes
 * terminals through the daemon, or `null` on ineligible platforms (CAN-9913).
 * Called by the Lane 7 cutover factory; the gateway wraps this module's
 * singletons so callers avoid a dynamic import.
 */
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

/** Daemon terminals, composed into the routed port on first placement. */
export function getDaemonTerminals(): RemoteTerminals {
  const existing = workerTerminal.daemonTerminals;
  if (existing) return existing;
  const host = createDesktopTerminalHost();
  const daemon = new RemoteTerminals({
    transport,
    persistence: terminalPersistenceStore,
    // A daemon that keeps the worktree record gets each terminal's
    // attribution, and main records none of its output (CAN-7051, q-28 (4)).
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
      // Includes main's own lost verdict; a window stream ending is never one.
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
