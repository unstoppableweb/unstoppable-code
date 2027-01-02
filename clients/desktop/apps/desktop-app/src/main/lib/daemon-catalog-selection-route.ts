import { createHash } from 'node:crypto';
import {
  CATALOG_READ_SELECTION_PEER_GRANT,
  CATALOG_SELECTION_NOT_WRITTEN,
  type CoreCatalogHandlers,
} from '@canopy/core-runtime/node/catalog';
import { CanopyClientError } from '@canopy/core-client';
import type {
  CanopyDispatcherHandlerMap,
  CanopyDispatcherInstructionHandlerMap,
  PlatformOperatingSystem,
} from '@canopy/core-runtime';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  CATALOG_GRANTS,
  type CORE_CATALOG_INSTRUCTION_DEFINITIONS,
  type CORE_CATALOG_QUERY_DEFINITIONS,
  type CanopyCallerDescriptor,
  type CatalogEntry,
  type WorkerPipelineHostRequest,
  isUnknownKeyedWriteOutcome,
} from '@canopy/protocol/canopy-core';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from '../canopy-runtime/electron-daemon-access';
import {
  daemonUnreachableReason,
  isElectronDaemonPreForwardRefusal,
  markUnreachable,
} from '../canopy-runtime/electron-daemon-connection';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import { afterSave } from '../canopy-runtime/electron-daemon-worktree-settings-access';
import { markDesktopW5ReadCacheDirty } from '../canopy-runtime/w5-read-cache-server';
import {
  ensureDaemonPipelineOwnerSettlement,
  setDaemonPipelineOwnerScopeHandler,
  type DaemonPipelineOwnerAnswer,
} from '../pipelines/daemon-pipeline-owner';
import {
  daemonHostPlatform,
  daemonUnavailableError,
} from './daemon-mcp-curated-route';
import { logMainProcessWarn } from './main-process-logging';
import { getDataDir, isSameDataRoot } from './paths';
import { prepareDaemonPluginDefaultsSave } from './workspace-persistence';
import { markDaemonPluginDefaultsUnsettled } from './workspace-plugin-defaults';

type QueryHandlers = CanopyDispatcherHandlerMap<
  typeof CORE_CATALOG_QUERY_DEFINITIONS
>;
type InstructionHandlers = CanopyDispatcherInstructionHandlerMap<
  typeof CORE_CATALOG_INSTRUCTION_DEFINITIONS
>;
type SnapshotHandler = QueryHandlers['core.catalog.snapshot.get'];
type SelectionGetHandler = QueryHandlers['core.catalog.selection.get'];
type SelectionUpdateHandler =
  InstructionHandlers['core.catalog.selection.update'];

export const DAEMON_CATALOG_SELECTION_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

const OWNER_SCOPE = 'core:catalog';
const owner = new AbortController();
let ownerHandlerRegistered = false;

const ownerFailure = (message: string): DaemonPipelineOwnerAnswer => ({
  result: { status: 'failure', failureReason: null, message, outputs: {} },
});

async function handleCatalogOwnerRequest(
  envelope: WorkerPipelineHostRequest,
): Promise<DaemonPipelineOwnerAnswer> {
  const request = envelope.request;
  if (request.action !== 'owner.catalog.mainFacts')
    return ownerFailure(`Unsupported owner action: ${request.action}`);
  try {
    const { readDesktopCatalogMainFacts } =
      await import('../canopy-runtime/core-catalog-host');
    return {
      result: {
        status: 'owner',
        value: await readDesktopCatalogMainFacts(request),
      },
    };
  } catch (error) {
    logMainProcessWarn('Catalog main facts unavailable', {
      reason: error instanceof Error ? error.name : typeof error,
    });
    return ownerFailure('The catalog facts cannot be read right now.');
  }
}

export function registerDaemonCatalogOwnerHandler(): void {
  if (ownerHandlerRegistered) return;
  setDaemonPipelineOwnerScopeHandler(OWNER_SCOPE, handleCatalogOwnerRequest);
  ownerHandlerRegistered = true;
}

function selected(): boolean {
  const platform = daemonHostPlatform();
  return (
    platform !== null &&
    DAEMON_CATALOG_SELECTION_PLATFORMS[platform] === true &&
    !getElectronDaemonHealth().isLatched()
  );
}

async function onSession<T>(
  call: (session: ElectronDaemonClient) => Promise<T>,
  options: { readonly needsOwner?: boolean } = {},
): Promise<T> {
  if (!selected()) throw daemonUnavailableError();
  getElectronDaemonHealth().setConsumerEnabled('catalog_plugin_reads', true);
  const needsOwner = options.needsOwner !== false;
  if (needsOwner) registerDaemonCatalogOwnerHandler();
  let context: { authorityId: string; canonicalDataRoot: string };
  try {
    context = await getElectronDaemonFilesContext();
    if (needsOwner) await ensureDaemonPipelineOwnerSettlement();
  } catch (error) {
    throw unavailable(markUnreachable(error, 'host_unavailable'));
  }
  if (!(await isSameDataRoot(context.canonicalDataRoot, getDataDir()))) {
    logMainProcessWarn('Catalog selection unavailable', {
      code: 'data_root_mismatch',
    });
    throw daemonUnavailableError();
  }
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:catalog-selection',
    authorityId: context.authorityId,
    interfaceKind: 'desktop',
    grants: [
      CATALOG_GRANTS.read,
      CATALOG_GRANTS.write,
      CATALOG_READ_SELECTION_PEER_GRANT,
      'core.workspace.plugins.write',
    ],
  };
  let session: ElectronDaemonClient;
  try {
    session = (await getElectronDaemonConnections().get(caller, owner.signal))
      .client;
  } catch (error) {
    throw unavailable(error);
  }
  try {
    return await call(session);
  } catch (error) {
    throw unavailable(
      session.signal.aborted && !owner.signal.aborted
        ? markUnreachable(error, 'connection_lost')
        : error,
    );
  }
}

function unavailable(error: unknown): unknown {
  const reason = daemonUnreachableReason(error);
  if (reason !== null) {
    getElectronDaemonHealth().noteFallback('catalog_plugin_reads', reason);
    logMainProcessWarn('Catalog selection unavailable', {
      code: 'daemon_unreachable',
      reason,
    });
    return daemonUnavailableError();
  }
  return error instanceof CanopyClientError
    ? new CanopyOperationError(error.payload, error)
    : error;
}

const KEY_MAX = 512;

export function daemonCatalogSelectionKey(
  principalId: string,
  key: string,
): string {
  const scope = createHash('sha256')
    .update(principalId, 'utf8')
    .digest('hex')
    .slice(0, 16);
  const scoped = `p:${scope}:${key}`;
  return scoped.length <= KEY_MAX
    ? scoped
    : `p:${scope}:sha256:${createHash('sha256').update(key, 'utf8').digest('hex')}`;
}

export const daemonCatalogSnapshot: SnapshotHandler = (params) =>
  onSession((session) => session.query('core.catalog.snapshot.get', params));

export const daemonCatalogSelectionGet: SelectionGetHandler = (params) =>
  onSession((session) => session.query('core.catalog.selection.get', params));

type PreparedPreimage = {
  preimage: string;
  holders: number;
  uncertain: boolean;
};
const preparedPreimages = new Map<string, PreparedPreimage>();

function refusedBeforeWriting(error: unknown): boolean {
  if (
    !(error instanceof CanopyClientError) ||
    daemonUnreachableReason(error) !== null ||
    error.payload.kind !== 'unavailable'
  )
    return false;
  const details: unknown = error.payload.details;
  return (
    typeof details === 'object' &&
    details !== null &&
    (details as { reason?: unknown }).reason ===
      CATALOG_SELECTION_NOT_WRITTEN.reason
  );
}

const UNSETTLED_KINDS = new Set([
  'unavailable',
  'cancelled',
  'deadline_exceeded',
  'resource_exhausted',
]);

function sendOutcome(
  error: unknown,
  session: ElectronDaemonClient,
): 'uncertain' | 'refused' {
  if (refusedBeforeWriting(error)) return 'refused';
  if (
    !(error instanceof CanopyClientError) ||
    session.signal.aborted ||
    daemonUnreachableReason(error) !== null
  )
    return 'uncertain';
  const { payload } = error;
  return isUnknownKeyedWriteOutcome(payload) ||
    UNSETTLED_KINDS.has(payload.kind) ||
    payload.retry.kind === 'same_request' ||
    payload.retry.kind === 'same_idempotency_key'
    ? 'uncertain'
    : 'refused';
}

export const daemonCatalogSelectionUpdate: SelectionUpdateHandler = async (
  params,
  context,
) => {
  const workspaceId =
    params.scope.workspaceId !== undefined &&
    params.scope.worktreeId === undefined &&
    params.scope.chatId === undefined
      ? params.scope.workspaceId
      : undefined;
  const key = daemonCatalogSelectionKey(
    context.caller.principalId,
    params._meta.idempotencyKey,
  );
  const attempt =
    workspaceId === undefined ? undefined : JSON.stringify([workspaceId, key]);
  let held: PreparedPreimage | undefined;
  let outcome = 'uncertain' as 'written' | 'uncertain' | 'refused';
  let notForwarded: boolean = false;
  try {
    return await onSession(async (session) => {
      let entry =
        attempt === undefined ? undefined : preparedPreimages.get(attempt);
      if (
        attempt !== undefined &&
        workspaceId !== undefined &&
        entry === undefined
      ) {
        if (preparedPreimages.size >= 128) throw daemonUnavailableError();
        let prepared: string;
        try {
          prepared = await prepareDaemonPluginDefaultsSave(workspaceId, null);
        } catch (error) {
          throw error instanceof CanopyOperationError
            ? error
            : daemonUnavailableError();
        }
        entry = preparedPreimages.get(attempt);
        if (!entry) {
          entry = { preimage: prepared, holders: 0, uncertain: false };
          preparedPreimages.set(attempt, entry);
        }
      }
      if (entry) entry.holders += 1;
      held = entry;
      const preimage = entry?.preimage;
      try {
        const result = await session.instruction(
          'core.catalog.selection.update',
          {
            ...params,
            _meta: {
              ...params._meta,
              idempotencyKey: key,
              pluginDefaultsPreimage: preimage,
            },
          },
        );
        outcome = 'written';
        return result;
      } catch (error) {
        outcome = sendOutcome(error, session);
        notForwarded = isElectronDaemonPreForwardRefusal(error);
        throw error;
      }
    });
  } finally {
    if (held !== undefined && attempt !== undefined) {
      held.holders -= 1;
      if (outcome !== 'refused') held.uncertain = outcome === 'uncertain';
      if (
        held.holders === 0 &&
        !held.uncertain &&
        preparedPreimages.get(attempt) === held
      )
        preparedPreimages.delete(attempt);
    }
    if (workspaceId !== undefined) {
      try {
        if (held !== undefined && outcome !== 'refused' && !notForwarded)
          await afterSave({
            operation: 'core.workspace.plugins.update',
            workspaceId,
          });
        else {
          markDesktopW5ReadCacheDirty([{ kind: 'manifest', workspaceId }]);
          markDaemonPluginDefaultsUnsettled(workspaceId, false);
        }
      } catch (error) {
        logMainProcessWarn('Catalog selection mark failed', {
          reason: error instanceof Error ? error.name : typeof error,
        });
      }
    }
  }
};

type PublishHandler =
  CoreCatalogHandlers['instructions']['core.catalog.entry.publish'];

export function withDaemonPluginPublish(
  inProcess: PublishHandler,
): PublishHandler {
  return (params, context) =>
    params.kind === 'plugin' && params.package === undefined
      ? onSession((session) =>
          session.instruction('core.catalog.entry.publish', {
            ...params,
            _meta: {
              ...params._meta,
              idempotencyKey: daemonCatalogSelectionKey(
                context.caller.principalId,
                params._meta.idempotencyKey,
              ),
            },
          }),
        )
      : inProcess(params, context);
}

type UnpublishHandler =
  CoreCatalogHandlers['instructions']['core.catalog.entry.unpublish'];

export const daemonCatalogEntryUnpublish: UnpublishHandler = (
  params,
  context,
) =>
  onSession(
    (session) => {
      context.markDispatched?.();
      const deadlineAt = context.metadata?.deadlineAt;
      const meta = {
        ...params._meta,
        idempotencyKey: daemonCatalogSelectionKey(
          context.caller.principalId,
          params._meta.idempotencyKey,
        ),
        ...(deadlineAt !== undefined &&
        !('deadlineAt' in params._meta && params._meta.deadlineAt)
          ? { deadlineAt }
          : {}),
      };
      return session.instruction(
        'core.catalog.entry.unpublish',
        params.kind === 'collection'
          ? { ...params, _meta: meta }
          : { ...params, _meta: meta },
        { signal: context.signal },
      );
    },
    { needsOwner: false },
  );

export async function readDaemonSnapshot(): Promise<CatalogEntry[]> {
  return (
    await onSession((session) =>
      session.query('core.catalog.snapshot.get', {
        scope: {},
        kinds: [],
        includeUnavailable: true,
      }),
    )
  ).entries;
}
