import {
  CanopyClientError,
  type CanopyClientInstructionOptions,
} from '@canopy/core-client';
import type { CanopyInstructionOptions } from '@canopy/core-runtime';
import {
  CanopyOperationError,
  DAEMON_LEASE_REQUIRED_MESSAGE,
} from '@canopy/core-runtime/runtime/errors';
import {
  WORKER_FILESYSTEM_FILE_WRITE_SHARED_LOCK_REVISION,
  type FilesystemEntryMutationHost,
} from '@canopy/core-runtime/node';
import {
  WORKER_FILESYSTEM_DIRECTORY_CREATE_BRIDGE_ORIGIN_REVISION,
  WORKER_FILESYSTEM_FILE_WRITE_BRIDGE_ORIGIN_REVISION,
  type CanopyCallerDescriptor,
  type CanopyWorkspaceScope,
  type WorkerFilesystemRemoteDeviceOrigin,
} from '@canopy/protocol/canopy-core';
import type {
  FileTreeMutationRequest,
  FileTreeMutationResponse,
} from '@canopy/desktop-shared/types';
import { DAEMON_FILES_EXCLUDED_WORKSPACE_IDS } from './daemon-files-route';
import type {
  DaemonFilesRouteOptions,
  DaemonFilesRouteSender,
} from './daemon-files-route';
import {
  entryClient,
  entryHost,
  entrySession,
  windowClosed,
} from './daemon-entry-selection';
import {
  evaluateLocalRouteTarget,
  resolveLocalRouteScope,
} from './daemon-read-route-guard';
import { coreCheckoutWriteCaller } from './daemon-checkout-write-route';
import { remoteBridgeOfCaller } from './desktop-ipc-caller';
import { daemonUnreachableReason } from './electron-daemon-connection';
import type { ElectronDaemonClient } from './electron-daemon-host';
import {
  createFileTreeEntryForLegacyIpc,
  deleteFileTreeEntryForLegacyIpc,
  EntryWriteUnavailable,
  saveTextFileForLegacyIpc,
  toLegacyFileSaveError,
  transferFileTreeEntryForLegacyIpc,
  toLegacyFileTreeMutationError,
  type DirectoryCreateDispatch,
  type FileWriteDispatch,
  type LegacyTextFileSave,
  type LegacyTextFileSaveResult,
  type EntryCopyDispatch,
  type EntryDeleteDispatch,
  type EntryMoveDispatch,
  type LegacyEntryMutationHost,
} from './worker-filesystem-mutation-adapter';

export interface DaemonEntryRouteOptions extends Pick<
  DaemonFilesRouteOptions,
  'lifetime' | 'workspaceType' | 'resolveWorktreeTargetIds'
> {
  readonly host: FilesystemEntryMutationHost;
  readonly hostContext: () => Promise<{ readonly authorityId: string }>;
  readonly connections: () => {
    get(
      caller: CanopyCallerDescriptor,
      owner: AbortSignal,
    ): Promise<{
      readonly signal?: AbortSignal;
      readonly client: Pick<
        ElectronDaemonClient,
        'instruction' | 'query' | 'signal' | 'manifest'
      >;
    }>;
  };
  /** Sees a failed mutation's typed error before it becomes the legacy error. */
  readonly onFailure?: (error: CanopyOperationError) => void;
  /**
   * Main's own session for a paired Remote Control controller's saves and
   * creates (CAN-9912): the app-lifetime owner of the core Files caller, and
   * whether this desktop owns the daemon's split-lock fence. Omitted: they
   * are refused.
   */
  readonly bridgeSession?: {
    readonly owner: AbortSignal;
    readonly fenceOwned?: () => boolean;
  };
}

export interface DaemonEntryRequest {
  /**
   * The requesting window. Omitted only for App Advisor's writes, which main
   * sends on its own session (`entrySession`, CAN-9912).
   */
  readonly sender?: DaemonFilesRouteSender;
  readonly caller: CanopyCallerDescriptor;
  /**
   * A paired controller's bridge only: whether its session may still commit
   * (remoteBridgeCommitGuard), checked again right before each send.
   */
  readonly mayCommit?: () => boolean;
}

/**
 * A paired Remote Control controller's save or create this desktop cannot
 * send to its daemon (CAN-9912): refused before any effect, never run in
 * process. The same kind and code as the daemon's own admission refusal
 * (git-bridge-admission.ts); `operation-codes.ts` gives the reply its copy.
 */
export function pairedFileWriteRefused(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'permission_denied',
    code: 'worker.filesystem.write.callerRefused',
    message: "A paired device can't change this file now.",
    retry: { kind: 'never' },
  });
}

/** Whether the client admits a paired-device origin on both instructions. */
function admitsBridgeOrigin(client: {
  readonly manifest: Pick<ElectronDaemonClient['manifest'], 'schemaRevisions'>;
}): boolean {
  const revisions = client.manifest.schemaRevisions;
  return (
    (revisions?.get('worker.filesystem.file.write') ?? 1) >=
      WORKER_FILESYSTEM_FILE_WRITE_BRIDGE_ORIGIN_REVISION &&
    (revisions?.get('worker.filesystem.directory.create') ?? 1) >=
      WORKER_FILESYSTEM_DIRECTORY_CREATE_BRIDGE_ORIGIN_REVISION
  );
}

interface EntryDispatch {
  remove: EntryDeleteDispatch;
  copy: EntryCopyDispatch;
  move: EntryMoveDispatch;
  file: FileWriteDispatch;
  directory: DirectoryCreateDispatch;
}

export interface DaemonEntryRoute {
  mutate(
    request: FileTreeMutationRequest,
    context: DaemonEntryRequest,
  ): Promise<FileTreeMutationResponse>;
  save(
    save: LegacyTextFileSave,
    context: DaemonEntryRequest,
  ): Promise<LegacyTextFileSaveResult>;
}

/**
 * Whether the daemon advertises that its `file.write` replaces take the data
 * root's lock desktop main shares (CAN-9912); an older daemon serves the
 * operation without it.
 */
export function sharesReplaceLock(client: {
  readonly manifest: Pick<ElectronDaemonClient['manifest'], 'schemaRevisions'>;
}): boolean {
  return (
    (client.manifest.schemaRevisions?.get('worker.filesystem.file.write') ??
      1) >= WORKER_FILESYSTEM_FILE_WRITE_SHARED_LOCK_REVISION
  );
}

function refused(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    message,
    retry: { kind: 'never' },
  });
}

/**
 * The daemon route for file-tree mutations and text saves. Production builds
 * it per selected mutation (`getDesktopDaemonEntryRoute`).
 */
export function createDaemonEntryRoute(
  options: DaemonEntryRouteOptions,
): DaemonEntryRoute {
  function route<
    Request extends FileTreeMutationRequest | LegacyTextFileSave,
    Result,
  >(
    project: (
      dispatch: EntryDispatch,
      host: LegacyEntryMutationHost,
      request: Request,
      context: DaemonEntryRequest,
    ) => Promise<Result>,
  ): (request: Request, context: DaemonEntryRequest) => Promise<Result> {
    return async (request, context) => {
      const scope = {
        workspaceId: request.projectId,
        worktreeId: request.worktreeId,
      };
      try {
        // Bind the requesting document before async admission can outlive it.
        const { owner, caller: sessionCaller } = entrySession(
          options.lifetime,
          context,
        );
        // CAN-9912: a paired controller's save or create goes on main's own
        // peer session naming the device, for the daemon to admit. It never
        // runs in process: whatever cannot be sent is refused.
        const bridge = remoteBridgeOfCaller(context.caller);
        const { mayCommit } = context;
        const session = bridge === null ? undefined : options.bridgeSession;
        if (
          bridge !== null &&
          (bridge.bridgeId !== context.sender?.id ||
            // Checked again on the sending client; refused here before any
            // effect, including the save's activity update.
            mayCommit?.() !== true ||
            session === undefined ||
            session.fenceOwned?.() === false ||
            ('operation' in request &&
              request.operation !== 'create-file' &&
              request.operation !== 'create-directory'))
        )
          throw pairedFileWriteRefused();
        const origin: WorkerFilesystemRemoteDeviceOrigin | undefined =
          bridge === null
            ? undefined
            : {
                kind: 'remoteDevice',
                deviceId: bridge.controllerDeviceId,
                clientInstanceId: context.caller.clientInstanceId,
              };
        // The projections skip this when both root ids are supplied.
        await options.host.assertMutable(scope);
        const lookups: Parameters<typeof resolveLocalRouteScope>[0]['lookups'] =
          {
            workspaceType: options.workspaceType,
            resolveWorktreeTargetIds: options.resolveWorktreeTargetIds,
            excludedWorkspaceIds: DAEMON_FILES_EXCLUDED_WORKSPACE_IDS,
            routedWorkspaceTypes: new Set([
              'single-repo',
              'multi-repo',
              'cowork',
            ]),
          };
        // A paired controller and App Advisor are admitted by caller above
        // and by the daemon; only a window's sender is checked here.
        const target =
          bridge === null && context.sender
            ? evaluateLocalRouteTarget({
                shape: 'worktree',
                scope,
                caller: context.caller,
                senderId: context.sender.id,
                lookups,
              })
            : resolveLocalRouteScope({ shape: 'worktree', scope, lookups });
        if (!target || target.shape !== 'worktree') {
          if (bridge !== null) throw pairedFileWriteRefused();
          throw refused('This entry mutation has no daemon route.');
        }
        // A local window's outage refuses as unavailable (CAN-9913); a paired
        // controller's keeps its own path (CAN-9912).
        const daemonHost = await (bridge === null
          ? entryHost(options)
          : options.hostContext());
        // Copy and directory creation use the session's authority implicitly.
        const createScope = {
          workspaceId: target.workspaceId,
          worktreeId: target.worktreeId,
        };
        const mapped: CanopyWorkspaceScope = {
          ...createScope,
          authorityId: daemonHost.authorityId,
        };
        const client = async (): Promise<
          Pick<
            ElectronDaemonClient,
            'instruction' | 'query' | 'signal' | 'manifest'
          >
        > => {
          await options.host.assertMutable(scope);
          if (owner.aborted) throw windowClosed();
          if (session === undefined)
            try {
              return entryClient(
                await options
                  .connections()
                  .get(
                    { ...sessionCaller, authorityId: daemonHost.authorityId },
                    owner,
                  ),
              );
            } catch (error) {
              if (!owner.aborted && daemonUnreachableReason(error))
                throw new EntryWriteUnavailable();
              throw error;
            }
          // CAN-10106: main's existing core Git session on its proven peer,
          // which also holds worker.filesystem.bridgeOrigin; no new socket.
          // It keeps the app's lifetime; the bridge's own only cancels this
          // call.
          try {
            return (
              await options.connections().get(
                {
                  ...coreCheckoutWriteCaller,
                  authorityId: daemonHost.authorityId,
                },
                session.owner,
              )
            ).client;
          } catch (error) {
            if (daemonUnreachableReason(error) !== null)
              throw pairedFileWriteRefused();
            throw error;
          }
        };
        /** A paired write's last checks on the client that sends it. */
        const admitPaired = (
          connected: Pick<ElectronDaemonClient, 'manifest'>,
        ): void => {
          // A controller that lost its pairing while this waited sends
          // nothing, as does a daemon that cannot admit the origin.
          if (
            origin !== undefined &&
            (!admitsBridgeOrigin(connected) || mayCommit?.() !== true)
          )
            throw pairedFileWriteRefused();
        };
        const host: LegacyEntryMutationHost = {
          os: options.host.os,
          assertMutable: () => options.host.assertMutable(scope),
          // Never resolve omitted ids through the desktop catalog: the renderer
          // ids and the instruction must belong to the daemon's same backend.
          roots: async () => {
            const connected = await client();
            return (
              await connected.query(
                'worker.filesystem.roots.list',
                { scope: mapped },
                { signal: owner },
              )
            ).roots;
          },
        };
        const send = async <Result>(
          key: string,
          call: CanopyInstructionOptions,
          run: (
            connected: Pick<ElectronDaemonClient, 'instruction' | 'manifest'>,
            options: CanopyClientInstructionOptions,
          ) => Promise<Result>,
        ): Promise<Result> => {
          const connected = await client();
          const { signal } = connected;
          let dispatched = false;
          const abortedBeforeDispatch = owner.aborted || signal.aborted;
          try {
            const pending = run(connected, {
              metadata: call.metadata,
              signal: owner,
            });
            // Pre-aborted clients reject asynchronously; the lifetime fence throws.
            dispatched = !abortedBeforeDispatch;
            return await pending;
          } catch (error) {
            const payload =
              error instanceof CanopyClientError ||
              error instanceof CanopyOperationError
                ? error.payload
                : null;
            if (
              payload?.retry.kind === 'same_idempotency_key' ||
              (dispatched && (owner.aborted || signal.aborted))
            ) {
              // A retired connection can replace the dispatched result with cancellation.
              // Legacy callers cannot replay the key yet (CAN-4733/E2).
              throw new CanopyOperationError({
                kind: 'unavailable',
                message:
                  'The change may have completed. Check your files before trying again.',
                details: { idempotencyKey: key },
                retry: { kind: 'same_idempotency_key' },
              });
            }
            // Only a window's definitive lease refusal is safe to repeat. The
            // uncertain-send fence above always takes precedence.
            if (
              origin === undefined &&
              payload?.kind === 'not_found' &&
              payload.code === undefined &&
              payload.message === DAEMON_LEASE_REQUIRED_MESSAGE
            )
              throw new EntryWriteUnavailable();
            // The create projection checks for a concurrent parent mkdir
            // before translating this refusal into the legacy error.
            if (
              'operation' in request &&
              request.operation === 'create-file' &&
              error instanceof CanopyClientError &&
              error.payload.code === 'worker.filesystem.entry.exists'
            )
              throw new CanopyOperationError(error.payload);
            throw error;
          }
        };
        // One fresh key per instruction. No retries or fallback after dispatch.
        const dispatch: EntryDispatch = {
          remove: (params, call) =>
            send(params._meta.idempotencyKey, call, (connected, opts) =>
              connected.instruction(
                'worker.filesystem.entry.delete',
                { ...params, scope: mapped },
                opts,
              ),
            ),
          copy: (params, call) =>
            send(params._meta.idempotencyKey, call, (connected, opts) =>
              connected.instruction(
                'worker.filesystem.entry.copy',
                { ...params, scope: createScope },
                opts,
              ),
            ),
          move: (params, call) =>
            send(params._meta.idempotencyKey, call, (connected, opts) =>
              connected.instruction(
                'worker.filesystem.entry.move',
                { ...params, scope: mapped },
                opts,
              ),
            ),
          file: async (params, call) => {
            // The IPC reservation is still held here. Await main's activity
            // update even when the fence stream coalesces this save.
            if (!params.createOnly) await options.host.beforeReplace?.(scope);
            return send(
              params._meta.idempotencyKey,
              call,
              (connected, opts) => {
                // A paired save keeps its typed refusal even on a daemon
                // without the shared lock (CAN-9912).
                admitPaired(connected);
                // A reconnect since capability selection may have retired
                // the original lease. Check the actual sending client.
                if (!params.createOnly && !sharesReplaceLock(connected))
                  throw refused(
                    'The background service cannot save this file safely. Nothing was written.',
                  );
                return connected.instruction(
                  'worker.filesystem.file.write',
                  { ...params, scope: mapped, ...(origin && { origin }) },
                  opts,
                );
              },
            );
          },
          directory: (params, call) =>
            send(params._meta.idempotencyKey, call, (connected, opts) => {
              admitPaired(connected);
              return connected.instruction(
                'worker.filesystem.directory.create',
                { ...params, scope: createScope, ...(origin && { origin }) },
                opts,
              );
            }),
        };
        return await project(dispatch, host, request, context);
      } catch (error) {
        const normalized =
          error instanceof CanopyClientError
            ? new CanopyOperationError(error.payload)
            : error;
        if (normalized instanceof CanopyOperationError)
          options.onFailure?.(normalized);
        throw 'operation' in request
          ? toLegacyFileTreeMutationError(normalized)
          : toLegacyFileSaveError(normalized);
      }
    };
  }

  return {
    mutate: route((dispatch, host, request, context) => {
      switch (request.operation) {
        case 'delete':
          return deleteFileTreeEntryForLegacyIpc(
            dispatch.remove,
            host,
            request,
            context,
          );
        case 'copy':
        case 'move':
          return transferFileTreeEntryForLegacyIpc(
            dispatch,
            host,
            request,
            context,
          );
        case 'create-file':
        case 'create-directory':
          // The parent stat needs local paths. Resolve omitted root IDs
          // against the daemon's catalog, just as for delete and transfer.
          return createFileTreeEntryForLegacyIpc(
            dispatch,
            options.host,
            request,
            context,
            host,
          );
      }
    }),
    save: route(async (dispatch, _host, save, context) => {
      const paired = remoteBridgeOfCaller(context.caller) !== null;
      try {
        const saved = await saveTextFileForLegacyIpc(
          dispatch.file,
          options.host,
          save,
          context,
        );
        // An unrouted save is main's direct write: never a paired controller's.
        if (saved !== 'unrouted' || !paired) return saved;
      } catch (error) {
        // A root outage is a window's retry advice, never a paired one's.
        if (!paired || !(error instanceof EntryWriteUnavailable)) throw error;
      }
      throw pairedFileWriteRefused();
    }),
  };
}
