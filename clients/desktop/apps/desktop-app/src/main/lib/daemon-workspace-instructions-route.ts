import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { type PlatformOperatingSystem } from '@canopy/core-runtime';
import { createWorkspaceItemStoreLocks } from '@canopy/core-runtime/node/workspace/workspace-note-items';
import type { CoreWorkspaceInstructionsHandlers } from '@canopy/core-runtime/node/workspace/workspace-instructions';
import { CANOPY_MAX_MESSAGE_BYTES } from '@canopy/core-transport';
import {
  CORE_WORKSPACE_INSTRUCTIONS_GRANTS,
  type CanopyCallerDescriptor,
  type CoreWorkspaceInstructionsGetResult,
  type CoreWorkspaceInstructionsUpdateParams,
  type CoreWorkspaceInstructionsUpdateResult,
} from '@canopy/protocol/canopy-core';
import {
  daemonUnreachableReason,
  markUnreachable,
} from '../canopy-runtime/electron-daemon-connection';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from '../canopy-runtime/electron-daemon-access';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import { daemonWorktreeReadUnavailable } from '../canopy-runtime/electron-daemon-worktree-access';
import { hostPlatform, payloadOf } from './daemon-workspace-metadata-route';
import {
  isDaemonRoutableCaller,
  isDaemonRoutableWindowCaller,
} from '../canopy-runtime/daemon-routable-caller';

/**
 * Electron main's workspace instructions reads (CAN-8801) and writes
 * (CAN-9912) on the daemon.
 *
 * Reads: on a selected host main asks the daemon on its own instructions read
 * session; the daemon resolves the same file under the same data root. Only
 * main's own local desktop caller is routed: a remote device's bridge and
 * every other principal read in process, so the daemon never answers them
 * under main's lease (CAN-8408). Unselected hosts also read in process.
 * Once selected, an outage, dropped session or lapsed lease refuses the read
 * as unavailable (same_request). Other daemon refusals stand.
 *
 * Writes: on a selected host (macOS, Linux and Windows) only
 * a local window's IPC save (`isDaemonRoutableWindowCaller`) is routed on
 * main's own instructions write session. Every update (routed local-window
 * saves and retained in-process saves such as Portal and Remote Control) is
 * serialized per workspace before selecting either host so mirrored
 * `AGENTS.md`/`CLAUDE.md` writes never interleave across processes. A host
 * that isn't selected, a daemon latched or found unreachable before the send,
 * or a daemon whose manifest does not advertise
 * `core.workspace.instructions.update` runs in process. There is never an
 * in-process attempt after a send: a dropped session or unreachable failure
 * after the send is refused as `unavailable` with retry `same_request`, while
 * a reachable daemon's filesystem failures are mapped to sanitized filesystem
 * errors rather than reachability errors. Main keeps only its post-commit
 * telemetry effect once the daemon write succeeds.
 */

const INSTRUCTIONS_UPDATE = 'core.workspace.instructions.update';
const COULD_NOT_SAVE = "Couldn't save workspace instructions because";

/** Which hosts read workspace instructions from the daemon. macOS, Linux and Windows. */
export const DAEMON_WORKSPACE_INSTRUCTIONS_READ_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

/**
 * Which hosts send workspace instruction saves to the daemon. macOS, Linux
 * and Windows: since CAN-5771 D19 Electron main on Windows mints the owner
 * credential and is the proven desktop peer the daemon serves saves to. A
 * desktop that only attached is no peer; the daemon advertises no update to
 * it, so its saves stay in process before the send.
 */
export const DAEMON_WORKSPACE_INSTRUCTIONS_WRITE_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

/** Reads only local state: a host in `platforms` and the daemon not latched unreachable. */
function selects(
  platforms: Readonly<Record<PlatformOperatingSystem, boolean>>,
): boolean {
  let platform: PlatformOperatingSystem;
  try {
    platform = hostPlatformOperatingSystem();
  } catch {
    return false;
  }
  return platforms[platform] === true && !getElectronDaemonHealth().isLatched();
}

/** An outage never changes which host owns a local window's read. */
function selectDaemonWorkspaceInstructionsRead(): boolean {
  const platform = hostPlatform();
  return (
    platform !== null && DAEMON_WORKSPACE_INSTRUCTIONS_READ_PLATFORMS[platform]
  );
}

/** Reads only local state: a selected host and the daemon not latched unreachable. */
export function selectDaemonWorkspaceInstructionsWrite(): boolean {
  return selects(DAEMON_WORKSPACE_INSTRUCTIONS_WRITE_PLATFORMS);
}

const owner = new AbortController();

type InstructionsSession = Awaited<
  ReturnType<ReturnType<typeof getElectronDaemonConnections>['get']>
>['client'];

/**
 * Main's own instructions session for reads or writes. A host that can't be
 * set up is reported unreachable (`host_unavailable`): without a trusted host
 * no daemon can start, and nothing was sent.
 */
async function openSession(
  consumer: 'workspace_instruction_reads' | 'workspace_instruction_writes',
  clientInstanceId:
    | 'electron-main:workspace-instruction-reads'
    | 'electron-main:workspace-instruction-writes',
  grant: CanopyCallerDescriptor['grants'][number],
): Promise<InstructionsSession> {
  getElectronDaemonHealth().setConsumerEnabled(consumer, true);
  let authorityId: string;
  try {
    ({ authorityId } = await getElectronDaemonFilesContext());
  } catch (error) {
    throw markUnreachable(error, 'host_unavailable');
  }
  return (
    await getElectronDaemonConnections().get(
      {
        principalId: 'local-desktop-user',
        clientInstanceId,
        authorityId,
        interfaceKind: 'desktop',
        grants: [grant],
      },
      owner.signal,
    )
  ).client;
}

async function readWorkspaceInstructionsInDaemon(
  workspaceId: string,
): Promise<CoreWorkspaceInstructionsGetResult> {
  const health = getElectronDaemonHealth();
  if (health.isLatched()) throw daemonWorktreeReadUnavailable();
  let session: InstructionsSession | undefined;
  try {
    session = await openSession(
      'workspace_instruction_reads',
      'electron-main:workspace-instruction-reads',
      CORE_WORKSPACE_INSTRUCTIONS_GRANTS.read,
    );
    return await session.query('core.workspace.instructions.get', {
      workspaceId,
    });
  } catch (error) {
    const reason = daemonUnreachableReason(
      session?.signal.aborted && !owner.signal.aborted
        ? markUnreachable(error, 'connection_lost')
        : error,
    );
    if (reason !== null)
      health.noteFallback('workspace_instruction_reads', reason);
    // A missing file returns empty content. Only a lapsed lease returns not_found.
    if (reason !== null || payloadOf(error)?.kind === 'not_found')
      throw daemonWorktreeReadUnavailable();
    throw error instanceof CanopyClientError
      ? new CanopyOperationError(error.payload, error)
      : error;
  }
}

/** The instructions handlers with the local desktop caller's read routed to the daemon where selected. */
export function withDaemonWorkspaceInstructionsRead(
  handlers: CoreWorkspaceInstructionsHandlers,
): CoreWorkspaceInstructionsHandlers {
  const inProcess = handlers.queries['core.workspace.instructions.get'];
  return {
    ...handlers,
    queries: {
      'core.workspace.instructions.get': (params, context) =>
        isDaemonRoutableCaller(context?.caller) &&
        selectDaemonWorkspaceInstructionsRead()
          ? readWorkspaceInstructionsInDaemon(params.workspaceId)
          : inProcess(params, context),
    },
  };
}

/** Reachability/timeout kinds that do not prove the daemon left the instruction file unchanged. */
const UNKNOWN_OUTCOME_KINDS: ReadonlySet<string> = new Set([
  'cancelled',
  'deadline_exceeded',
  'unavailable',
]);

// The operation's error schema allows never, same_request and after_refresh.
function mayNotHaveSaved(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message: `${COULD_NOT_SAVE} the background service isn't reachable. Try again to finish this change.`,
    retry: { kind: 'same_request' },
  });
}

/**
 * A reachable daemon's `internal` reply. The daemon host already maps every
 * filesystem error of the write (disk full, not writable, changed while
 * saving) to its own kind inside the save lock, so only failures nobody typed
 * reach here; they keep the in-process save's filesystem-error answer.
 */
function saveFailed(error: CanopyClientError): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'internal',
      message: `${COULD_NOT_SAVE} of a filesystem error. Try again to finish this change.`,
      retry: { kind: 'same_request' },
    },
    error,
  );
}

/**
 * A workspace's instructions update: routed to the daemon on a selected host,
 * else `inProcess` when nothing was sent (unselected host, daemon latched or
 * unreachable before send, or older daemon whose manifest lacks the op).
 * Once sent, never falls back to `inProcess`.
 */
export async function updateWorkspaceInstructionsInDaemon(
  params: CoreWorkspaceInstructionsUpdateParams,
  inProcess: () => Promise<CoreWorkspaceInstructionsUpdateResult>,
  options?: { readonly maxMessageBytes?: number },
): Promise<CoreWorkspaceInstructionsUpdateResult> {
  if (!selectDaemonWorkspaceInstructionsWrite()) return inProcess();
  // The daemon takes one message per update; measure the wire envelope so a
  // payload near the boundary is rejected cleanly before framing.
  const limit = options?.maxMessageBytes ?? CANOPY_MAX_MESSAGE_BYTES;
  const envelopeBytes = Buffer.byteLength(
    JSON.stringify({
      jsonrpc: '2.0',
      id: Number.MAX_SAFE_INTEGER,
      method: INSTRUCTIONS_UPDATE,
      params,
    }),
    'utf8',
  );
  if (envelopeBytes > limit)
    throw new CanopyOperationError({
      kind: 'invalid_argument',
      message: `${COULD_NOT_SAVE} they're too large. Shorten them and try again.`,
      retry: { kind: 'never' },
    });
  let session: InstructionsSession;
  try {
    session = await openSession(
      'workspace_instruction_writes',
      'electron-main:workspace-instruction-writes',
      CORE_WORKSPACE_INSTRUCTIONS_GRANTS.write,
    );
  } catch (error) {
    const reason = daemonUnreachableReason(error);
    if (reason !== null) {
      // Nothing was sent: an unreachable daemon keeps the in-process path.
      getElectronDaemonHealth().noteFallback(
        'workspace_instruction_writes',
        reason,
      );
      return inProcess();
    }
    throw error instanceof CanopyClientError
      ? new CanopyOperationError(error.payload, error)
      : error;
  }
  // An older daemon that does not serve the update advertises none; nothing was sent.
  if (
    session.manifest !== undefined &&
    !session.manifest.has('operations', INSTRUCTIONS_UPDATE)
  )
    return inProcess();
  // No in-process attempt after a send.
  try {
    return await session.instruction(INSTRUCTIONS_UPDATE, params, {
      signal: session.signal,
    });
  } catch (error) {
    const wrapped =
      session.signal.aborted && !owner.signal.aborted
        ? markUnreachable(error, 'connection_lost')
        : error;
    if (
      daemonUnreachableReason(wrapped) !== null ||
      !(wrapped instanceof CanopyClientError) ||
      UNKNOWN_OUTCOME_KINDS.has(wrapped.payload.kind)
    )
      throw mayNotHaveSaved();
    if (wrapped.payload.kind === 'internal') throw saveFailed(wrapped);
    // A code-less not_found (evicted lease) or failed_precondition (moved lease)
    // is an ambiguous outcome: the dispatcher may have committed the write before
    // the fence fired (control-plane.ts:1092-1094). Treat as unknown outcome.
    if (
      !wrapped.payload.code &&
      (wrapped.payload.kind === 'not_found' ||
        wrapped.payload.kind === 'failed_precondition')
    )
      throw mayNotHaveSaved();
    throw new CanopyOperationError(wrapped.payload, wrapped);
  }
}

/**
 * Codes the daemon host only produces inside its per-workspace save lock
 * (daemon-workspace-instructions.ts `withSaveLock`), after any earlier save of
 * that workspace finished. A routed reply carrying one is a confirmed daemon
 * outcome, like a success. `invalidWorkspaceId` is checked before the lock, so
 * it confirms nothing.
 */
const IN_LOCK_REFUSAL_CODES: ReadonlySet<string> = new Set([
  'core.workspace.instructions.workspaceNotFound',
  'core.workspace.instructions.preconditionFailed',
  'core.workspace.instructions.unsupportedLayout',
]);

/**
 * Refuses an in-process save of `workspaceId` while an earlier routed save of
 * it has an unknown outcome. The daemon may still be writing (between the
 * AGENTS.md and CLAUDE.md writes), so only a confirmed daemon outcome lifts
 * this: a later routed save that succeeds or that the host refuses inside its
 * save lock. A reachability latch is not such an outcome: it does not show the
 * daemon's handler stopped. Used by both the retained-callers path and the
 * window in-process fallback so the decision is in one place.
 */
function assertNoUncertainSave(
  workspaceId: string,
  pendingUncertain: ReadonlySet<string>,
): void {
  if (pendingUncertain.has(workspaceId)) throw mayNotHaveSaved();
}

/**
 * The instructions handlers with a window's read and update routed to the
 * daemon where selected; every other caller is served in process. Every update
 * (routed or retained in process) is serialized per workspace before selecting
 * either host so mirrored AGENTS.md/CLAUDE.md writes never interleave across
 * processes. Main runs only its post-commit telemetry effect once a routed
 * update succeeds.
 *
 * After an ambiguous-outcome routed save (connection drop, deadline,
 * cancellation, or code-less evicted/moved lease fence), the workspace is added
 * to `pendingUncertain`. Any in-process save (retained callers or a window save
 * that falls back pre-send) is refused with mayNotHaveSaved() until a confirmed
 * daemon outcome clears the entry: a later routed save that succeeds, or one the
 * host refuses inside its per-workspace save lock. The latch never clears it;
 * the entry lives in memory, so the next app launch starts without it. Definite
 * failures (EACCES, ENOSPC, etc.) never set this — their outcome is known and
 * the in-process path stays available.
 */
export function withDaemonWorkspaceInstructions(
  handlers: CoreWorkspaceInstructionsHandlers,
  recordRoutedUpdate: (
    workspaceId: string,
    caller: CanopyCallerDescriptor,
  ) => void,
): CoreWorkspaceInstructionsHandlers {
  const inProcess = handlers.instructions['core.workspace.instructions.update'];
  const withUpdateLock = createWorkspaceItemStoreLocks();
  const pendingUncertain = new Set<string>();
  return {
    ...withDaemonWorkspaceInstructionsRead(handlers),
    instructions: {
      'core.workspace.instructions.update': (params, context) =>
        withUpdateLock(params.workspaceId, async () => {
          if (!isDaemonRoutableWindowCaller(context?.caller)) {
            assertNoUncertainSave(params.workspaceId, pendingUncertain);
            return inProcess(params, context);
          }
          let ranInProcess = false;
          try {
            const result = await updateWorkspaceInstructionsInDaemon(
              params,
              async () => {
                // A window save falling back in-process (latched, host
                // unavailable, unreachable before send) uses the same fence
                // as retained callers.
                assertNoUncertainSave(params.workspaceId, pendingUncertain);
                ranInProcess = true;
                return inProcess(params, context);
              },
            );
            if (!ranInProcess) {
              pendingUncertain.delete(params.workspaceId);
              recordRoutedUpdate(params.workspaceId, context.caller);
            }
            return result;
          } catch (error) {
            if (!ranInProcess && error instanceof CanopyOperationError) {
              if (
                error.payload.kind === 'unavailable' &&
                error.payload.retry.kind === 'same_request'
              )
                pendingUncertain.add(params.workspaceId);
              else if (
                error.payload.code !== undefined &&
                IN_LOCK_REFUSAL_CODES.has(error.payload.code)
              )
                pendingUncertain.delete(params.workspaceId);
            }
            throw error;
          }
        }),
    },
  };
}
