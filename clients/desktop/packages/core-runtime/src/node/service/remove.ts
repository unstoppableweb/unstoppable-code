import { randomUUID } from 'node:crypto';
import {
  ServiceNotOursError,
  type ServicePlatform,
  type ServiceRef,
  type ServiceState,
} from './backend';
import {
  isRemovalUnfinished,
  readServiceChange,
  type ServiceChangeRead,
  type ServiceLiveWork,
  type ServiceOutcome,
  type ServiceReply,
} from './change-record';
import type { ServiceHost } from './host';
import {
  assertServiceRootPrivateIfPresent,
  lstatIfPresent,
  readLauncherState,
  removeServiceStateFolder,
  removeServiceTrees,
  type ServicePaths,
  type ServiceRemoval,
} from './layout';
import {
  beginRecordedChange,
  errorDetail,
  finishRecordedChange,
  readServiceLiveWork,
  serviceDataRoot,
  withServiceLock,
  type ServiceBusy,
  type ServiceProgressListener,
} from './operation';
import {
  pathsFor,
  readServiceMark,
  servicePathsFor,
  serviceRefFor,
  type ServiceMark,
} from './registration';

export interface ServiceRemovedFiles {
  readonly ref: ServiceRef;
  readonly paths: ServicePaths;
  readonly dataRoot: string | null;
  readonly definitionRemoved: boolean;
  readonly removal: ServiceRemoval;
}

export type ServiceRemoveDetail =
  | { readonly kind: 'unreachable'; readonly detail: string }
  | ServiceBusy
  | { readonly kind: 'unowned'; readonly ref: ServiceRef }
  | { readonly kind: 'error'; readonly message: string }
  | { readonly kind: 'still_stopping'; readonly pid: number }
  | ({
      readonly kind: 'removed' | 'versions_in_use' | 'state_in_use';
    } & ServiceRemovedFiles);

export interface ServiceRemoveResult {
  readonly reply: ServiceReply;
  readonly detail: ServiceRemoveDetail;
}

export interface ServiceRemovalContext {
  readonly host: ServiceHost;
  readonly platform: ServicePlatform;
  readonly ref: ServiceRef;
  readonly managerPaths: ServicePaths;
  readonly mark: ServiceMark;
  readonly dataRoot: string | null;
  readonly operationId: string;
  readonly keepTree?: string;
  readonly onProgress: ServiceProgressListener;
}

async function isAnythingInstalled(
  { platform, mark }: ServiceRemovalContext,
  paths: ServicePaths,
  state: ServiceState,
): Promise<boolean> {
  if (mark.kind === 'owned' || state.installed || state.mayStillRun)
    return true;
  const { commandLink, stateFolder } = platform.layout;
  return (
    (await lstatIfPresent(paths.root)) !== null ||
    (stateFolder && (await lstatIfPresent(paths.stateFolder)) !== null) ||
    (commandLink && (await readLauncherState(paths)) === 'service')
  );
}

export async function removeServiceUnderLock(
  context: ServiceRemovalContext,
): Promise<ServiceRemoveResult> {
  const { host, platform, ref, dataRoot, operationId, onProgress } = context;
  const { manager, folders, layout } = platform;
  const paths = await servicePathsFor(context.managerPaths, context.mark);
  const before = await manager.status(ref);
  await manager.assertOurs(ref, before);
  await assertServiceRootPrivateIfPresent(paths.root, host.home, folders);
  if (layout.stateFolder)
    await assertServiceRootPrivateIfPresent(
      paths.stateFolder,
      host.home,
      folders,
    );
  const change: ServiceChangeRead =
    dataRoot === null
      ? { kind: 'none' }
      : await readServiceChange(dataRoot, ref);
  if (change.kind === 'unread')
    onProgress({ kind: 'record_problem', detail: change.detail });
  const installed =
    isRemovalUnfinished(change) ||
    (await isAnythingInstalled(context, paths, before));
  let liveWork: ServiceLiveWork | 'unknown' | undefined;
  if (before.mayStillRun || before.pid > 0) {
    liveWork = await readServiceLiveWork(
      host,
      context.mark,
      before,
      onProgress,
    );
    onProgress({ kind: 'stopping', ref, state: before, liveWork });
  }
  const record = installed
    ? await beginRecordedChange(
        dataRoot,
        ref,
        { id: operationId, kind: 'remove' },
        onProgress,
      )
    : null;
  const end = async (
    outcome: ServiceOutcome,
    code: string | null,
    detail: ServiceRemoveDetail,
  ): Promise<ServiceRemoveResult> => {
    await finishRecordedChange(record, [outcome, code], onProgress);
    return {
      reply: {
        operationId,
        kind: 'remove',
        outcome,
        code,
        ...(liveWork !== undefined && { liveWork }),
      },
      detail,
    };
  };
  try {
    await manager.remove(ref, { keepDefinition: true });
    const after = await manager.status(ref);
    if (after.mayStillRun || after.pid !== 0)
      return await end('failed', 'still_stopping', {
        kind: 'still_stopping',
        pid: after.pid,
      });
    const removal = await removeServiceTrees({
      paths,
      cliName: host.cliName,
      os: host.os,
      commandLink: layout.commandLink,
      processes: platform.processes,
      ...(context.keepTree !== undefined && { keepTree: context.keepTree }),
    });
    const files = { ref, paths, dataRoot, removal, definitionRemoved: false };
    if (removal.inUse.length > 0)
      return await end('failed', 'versions_in_use', {
        ...files,
        kind: 'versions_in_use',
      });
    const { removed: definitionRemoved } = await manager.remove(ref);
    if (
      layout.stateFolder &&
      (await removeServiceStateFolder(paths, host.os)) === 'in_use'
    )
      return await end('failed', 'state_in_use', {
        ...files,
        definitionRemoved,
        kind: 'state_in_use',
      });
    return await end(installed ? 'removed' : 'already_absent', null, {
      ...files,
      definitionRemoved,
      kind: 'removed',
    });
  } catch (error) {
    return end(
      error instanceof ServiceNotOursError ? 'not_ours' : 'failed',
      'error',
      { kind: 'error', message: errorDetail(error) },
    );
  }
}

export async function removeService(
  host: ServiceHost,
  platform: ServicePlatform,
  request: {
    readonly operationId?: string;
    readonly onProgress: ServiceProgressListener;
  },
): Promise<ServiceRemoveResult> {
  const { onProgress } = request;
  const operationId = request.operationId ?? randomUUID();
  const refused = (
    outcome: ServiceOutcome,
    code: string,
    detail: ServiceRemoveDetail,
  ): ServiceRemoveResult => ({
    reply: { operationId, kind: 'remove', outcome, code },
    detail,
  });
  try {
    const preflight = await platform.manager.preflight();
    if (preflight.kind === 'unreachable')
      return refused('failed', 'manager_unreachable', preflight);
    const managerPaths = pathsFor(host, preflight);
    const ref = serviceRefFor(host, platform, preflight);
    const locked = await withServiceLock(host, managerPaths, async () => {
      const mark = await readServiceMark(platform, ref);
      if (mark.kind === 'unowned')
        return refused('not_ours', 'unowned', { kind: 'unowned', ref });
      return removeServiceUnderLock({
        host,
        platform,
        ref,
        managerPaths,
        mark,
        dataRoot: serviceDataRoot(host, mark, onProgress),
        operationId,
        onProgress,
      });
    });
    return locked.kind === 'busy'
      ? refused('busy', 'busy', locked)
      : locked.value;
  } catch (error) {
    return refused(
      error instanceof ServiceNotOursError ? 'not_ours' : 'failed',
      'error',
      { kind: 'error', message: errorDetail(error) },
    );
  }
}
