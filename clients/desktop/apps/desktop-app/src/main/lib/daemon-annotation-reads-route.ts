import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  canopyPermissionDeniedError,
} from '@canopy/core-runtime/runtime/errors';
import {
  type CanopyHandlerContext,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  annotationHostFiles,
  createAnnotationPathProjection,
  takeAnnotationHostFiles,
  type AnnotationFileRoot,
} from '@canopy/core-runtime/node/annotations';
import {
  isDaemonAnnotationScope,
  isDaemonAnnotationsWriter,
  readIndexedProjects,
} from '@canopy/core-runtime/node/annotations/daemon-writer-row';
import { STORAGE_OWNERSHIP } from '@canopy/core-runtime/storage';
import {
  ANNOTATION_ERROR_CODES,
  ANNOTATION_GRANTS,
  AnnotationFileRefSchema,
  type AnnotationEntityPath,
  type AnnotationFileRef,
  type AnnotationHostFile,
  type AnnotationScope,
  type CanopyCallerDescriptor,
  type CanopyQueryResult,
} from '@canopy/protocol/canopy-core';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import type { CoreAnnotationAdapter } from '../canopy-runtime/core-annotation-adapter';
import {
  daemonUnreachableReason,
  markUnreachable,
} from '../canopy-runtime/electron-daemon-connection';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from '../canopy-runtime/electron-daemon-access';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import { isDaemonRoutableCaller } from '../canopy-runtime/daemon-routable-caller';
import { logMainProcessWarn } from './main-process-logging';
import { getDataDir, isAppManagedChatWorkspace, isSameDataRoot } from './paths';
import { getWorkspaceType } from './workspace-registry';

export const DAEMON_ANNOTATION_READS_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

export function selectDaemonAnnotationReads(): boolean {
  const platform = hostPlatform();
  return (
    platform !== null &&
    DAEMON_ANNOTATION_READS_PLATFORMS[platform] === true &&
    !getElectronDaemonHealth().isLatched()
  );
}

export async function isDaemonScope(
  scope: AnnotationScope,
  access: 'write' | 'read' = 'write',
): Promise<boolean> {
  const id = scope.projectId;
  if (isBotProjectId(id)) return true;
  if (isAppManagedChatWorkspace(id) || !isDaemonAnnotationScope(id, true))
    return false;
  if (getWorkspaceType(id) !== null) return true;
  if (access === 'read' && !daemonOwnsAnnotations()) return false;
  const placed = (await readIndexedProjects(getDataDir()))?.(id);
  if (placed === 'served') return true;
  return placed !== 'unlisted' && access === 'write';
}

function hasHostHandle(value: unknown): boolean {
  return JSON.stringify(value).includes('"kind":"host"');
}

interface WriteFileRefs {
  readonly file?: AnnotationFileRef;
  readonly annotations?: readonly { readonly filePath: AnnotationEntityPath }[];
  readonly commentThreads?: readonly {
    readonly anchor: { readonly filePath?: AnnotationEntityPath };
  }[];
}

function writesHostFile(
  params: WriteFileRefs & { readonly document?: WriteFileRefs },
): boolean {
  return [params, params.document].some(
    (refs) =>
      refs !== undefined &&
      [
        refs.file,
        ...(refs.annotations ?? []).map(({ filePath }) => filePath),
        ...(refs.commentThreads ?? []).map(({ anchor }) => anchor.filePath),
      ].some((ref) => typeof ref === 'object' && ref.kind === 'host'),
  );
}

type AnnotationRootsReader = (
  scope: AnnotationScope,
) => Promise<readonly AnnotationFileRoot[]>;

async function decodesInMain(
  scope: AnnotationScope,
  answer: unknown,
  roots: AnnotationRootsReader,
): Promise<boolean> {
  const projection = createAnnotationPathProjection(scope, await roots(scope));
  let decodes = true;
  JSON.stringify(answer, (_key, value: unknown) => {
    const ref = AnnotationFileRefSchema.safeParse(value);
    if (decodes && ref.success && ref.data.kind === 'root') {
      try {
        projection.resolveFile(ref.data);
      } catch {
        decodes = false;
      }
    }
    return value;
  });
  return decodes;
}

const owner = new AbortController();
const IN_PROCESS = Symbol('in process');

async function askDaemon<T>(
  ask: (client: ElectronDaemonClient) => Promise<T>,
): Promise<T | typeof IN_PROCESS> {
  getElectronDaemonHealth().setConsumerEnabled('annotation_reads', true);
  const dataDir = getDataDir();
  let context: { authorityId: string; canonicalDataRoot: string };
  try {
    context = await getElectronDaemonFilesContext();
  } catch (error) {
    throw markUnreachable(error, 'host_unavailable');
  }
  if (!(await isSameDataRoot(context.canonicalDataRoot, dataDir)))
    return IN_PROCESS;
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:annotation-reads',
    authorityId: context.authorityId,
    interfaceKind: 'desktop',
    grants: [ANNOTATION_GRANTS.read],
  };
  const session = (
    await getElectronDaemonConnections().get(caller, owner.signal)
  ).client;
  let answer: T;
  try {
    answer = await ask(session);
  } catch (error) {
    throw session.signal.aborted && !owner.signal.aborted
      ? markUnreachable(error, 'connection_lost')
      : error;
  }
  return hasHostHandle(answer) ? IN_PROCESS : answer;
}

function readsInProcess(error: unknown): boolean {
  const payload =
    error instanceof CanopyClientError || error instanceof CanopyOperationError
      ? error.payload
      : undefined;
  return (
    payload?.kind === 'not_found' || payload?.kind === 'capability_unavailable'
  );
}

export async function readAnnotationsInDaemon<T>(
  scope: AnnotationScope,
  params: unknown,
  ask: (client: ElectronDaemonClient) => Promise<T>,
  inProcess: () => Promise<T>,
  roots: AnnotationRootsReader,
): Promise<T> {
  if (
    hasHostHandle(params) ||
    !selectDaemonAnnotationReads() ||
    !(await isDaemonScope(scope, 'read'))
  )
    return inProcess();
  let answer: T | typeof IN_PROCESS;
  try {
    answer = await askDaemon(ask);
  } catch (error) {
    const reason = daemonUnreachableReason(error);
    if (reason !== null) {
      getElectronDaemonHealth().noteFallback('annotation_reads', reason);
      return inProcess();
    }
    if (readsInProcess(error)) return inProcess();
    throw error instanceof CanopyClientError
      ? new CanopyOperationError(error.payload, error)
      : error;
  }
  return answer === IN_PROCESS || !(await decodesInMain(scope, answer, roots))
    ? inProcess()
    : answer;
}

function daemonOwnsAnnotations(): boolean {
  return isDaemonAnnotationsWriter(
    STORAGE_OWNERSHIP,
    hostPlatformOperatingSystem(),
  );
}

function daemonOwnedRefusal(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: ANNOTATION_ERROR_CODES.DAEMON_OWNED,
    message: 'Only the desktop app can change annotations.',
    details: { reason: 'DAEMON_OWNED' },
    retry: { kind: 'never' },
  });
}

function hostFileRefusal(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: ANNOTATION_ERROR_CODES.HOST_FILE,
    message:
      "Comments on a file outside the project's folders can't be changed.",
    details: { reason: 'HOST_FILE' },
    retry: { kind: 'never' },
  });
}

async function writesInDaemon(
  params: { readonly scope: AnnotationScope } & WriteFileRefs & {
      readonly document?: WriteFileRefs;
    },
  caller: CanopyCallerDescriptor | undefined,
): Promise<boolean> {
  if (!daemonOwnsAnnotations() || !(await isDaemonScope(params.scope)))
    return false;
  if (caller === undefined) throw daemonOwnedRefusal();
  if (!caller.grants.includes(ANNOTATION_GRANTS.write))
    throw canopyPermissionDeniedError();
  if (writesHostFile(params)) throw hostFileRefusal();
  return true;
}

let differentRootLogged = false;

async function writeAnnotationsInDaemon<T>(
  ask: (client: ElectronDaemonClient) => Promise<T>,
): Promise<T> {
  let context: { authorityId: string; canonicalDataRoot: string };
  try {
    context = await getElectronDaemonFilesContext();
  } catch (error) {
    throw unwritten(error);
  }
  if (!(await isSameDataRoot(context.canonicalDataRoot, getDataDir()))) {
    if (!differentRootLogged) {
      differentRootLogged = true;
      logMainProcessWarn(
        'Annotation writes refused: daemon serves a different data root',
      );
    }
    throw daemonOwnedRefusal();
  }
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:annotation-writes',
    authorityId: context.authorityId,
    interfaceKind: 'desktop',
    grants: [ANNOTATION_GRANTS.write],
  };
  let session: ElectronDaemonClient;
  try {
    session = (await getElectronDaemonConnections().get(caller, owner.signal))
      .client;
  } catch (error) {
    throw unwritten(error);
  }
  try {
    return await ask(session);
  } catch (error) {
    if (session.signal.aborted && !owner.signal.aborted)
      throw outcomeUnknown(error);
    if (error instanceof CanopyClientError)
      throw new CanopyOperationError(error.payload, error);
    throw error instanceof CanopyOperationError ? error : outcomeUnknown(error);
  }
}

function outcomeUnknown(cause: unknown): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'internal',
      code: ANNOTATION_ERROR_CODES.OUTCOME_UNKNOWN,
      message:
        "This worktree's file comments may not have been saved. Reload them before trying again.",
      details: { reason: 'OUTCOME_UNKNOWN', effects: 'unknown' },
      retry: { kind: 'never' },
    },
    cause,
  );
}

function unwritten(cause: unknown): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'unavailable',
      message: 'The annotation change could not be saved.',
      retry: { kind: 'never' },
    },
    cause,
  );
}

function unreadable(cause: unknown): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'unavailable',
      message: "This Bot's comments can't be read right now. Try again.",
      retry: { kind: 'never' },
    },
    cause,
  );
}

async function readBotInDaemon<T>(
  ask: (client: ElectronDaemonClient) => Promise<T>,
): Promise<T> {
  let session: ElectronDaemonClient;
  try {
    const { authorityId, canonicalDataRoot } =
      await getElectronDaemonFilesContext();
    if (!(await isSameDataRoot(canonicalDataRoot, getDataDir())))
      throw new Error('The daemon serves a different data root.');
    session = (
      await getElectronDaemonConnections().get(
        {
          principalId: 'local-desktop-user',
          clientInstanceId: 'electron-main:annotation-reads',
          authorityId,
          interfaceKind: 'desktop',
          grants: [ANNOTATION_GRANTS.read],
        },
        owner.signal,
      )
    ).client;
  } catch (error) {
    throw unreadable(error);
  }
  try {
    return await ask(session);
  } catch (error) {
    if (error instanceof CanopyClientError && !session.signal.aborted)
      throw new CanopyOperationError(error.payload, error);
    throw error instanceof CanopyOperationError ? error : unreadable(error);
  }
}

async function askForBot<
  Params extends { readonly scope: AnnotationScope },
  Result extends { hostFiles?: AnnotationHostFile[] },
>(
  params: Params,
  access: 'read' | 'write',
  caller: CanopyCallerDescriptor | undefined,
  ask: (
    client: ElectronDaemonClient,
    params: Params & { hostFiles: AnnotationHostFile[] },
  ) => Promise<Result>,
): Promise<Result> {
  if (access === 'write') {
    if (caller === undefined) throw daemonOwnedRefusal();
    if (!caller.grants.includes(ANNOTATION_GRANTS.write))
      throw canopyPermissionDeniedError();
  }
  const { scope } = params;
  const told = { ...params, hostFiles: annotationHostFiles(scope, params) };
  const answer = await (
    access === 'write' ? writeAnnotationsInDaemon : readBotInDaemon
  )((client) => ask(client, told));
  takeAnnotationHostFiles(scope, answer.hostFiles ?? []);
  const result = { ...answer };
  delete result.hostFiles;
  return result;
}

const forBot = ({ scope }: { readonly scope: AnnotationScope }): boolean =>
  isBotProjectId(scope.projectId);

export function withDaemonAnnotationReads(
  adapter: CoreAnnotationAdapter,
  roots: AnnotationRootsReader,
): CoreAnnotationAdapter {
  const inProcess = adapter.queries;
  const writes = adapter.instructions;
  const savedInMain = async (
    scope: AnnotationScope,
    context: CanopyHandlerContext,
    file: () => Promise<AnnotationFileRef>,
  ): Promise<CanopyQueryResult<'core.annotation.document.get'>> => {
    try {
      return await inProcess['core.annotation.document.get'](
        { scope, file: await file() },
        context,
      );
    } catch (error) {
      throw outcomeUnknown(error);
    }
  };
  return {
    instructions: {
      'core.annotation.document.save': async (params, context) => {
        if (forBot(params))
          return askForBot(params, 'write', context?.caller, (client, told) =>
            client.instruction('core.annotation.document.save', told),
          );
        if (!(await writesInDaemon(params, context?.caller)))
          return writes['core.annotation.document.save'](params, context);
        const saved = await writeAnnotationsInDaemon((client) =>
          client.instruction('core.annotation.document.save', params),
        );
        return hasHostHandle(saved)
          ? savedInMain(params.scope, context, () =>
              Promise.resolve(saved.document.file),
            )
          : saved;
      },
      'core.annotation.document.append': async (params, context) => {
        if (forBot(params))
          return askForBot(params, 'write', context?.caller, (client, told) =>
            client.instruction('core.annotation.document.append', told),
          );
        if (!(await writesInDaemon(params, context?.caller)))
          return writes['core.annotation.document.append'](params, context);
        const saved = await writeAnnotationsInDaemon((client) =>
          client.instruction('core.annotation.document.append', params),
        );
        return hasHostHandle(saved)
          ? savedInMain(params.scope, context, () =>
              Promise.resolve(saved.document.file),
            )
          : saved;
      },
      'core.annotation.document.dismiss': async (params, context) => {
        if (forBot(params))
          return askForBot(params, 'write', context?.caller, (client, told) =>
            client.instruction('core.annotation.document.dismiss', told),
          );
        if (!(await writesInDaemon(params, context?.caller)))
          return writes['core.annotation.document.dismiss'](params, context);
        const saved = await writeAnnotationsInDaemon((client) =>
          client.instruction('core.annotation.document.dismiss', params),
        );
        return hasHostHandle(saved)
          ? savedInMain(params.scope, context, () =>
              Promise.resolve(saved.document.file),
            )
          : saved;
      },
      'core.annotation.thread.reply': async (params, context) => {
        if (forBot(params))
          return askForBot(params, 'write', context?.caller, (client, told) =>
            client.instruction('core.annotation.thread.reply', told),
          );
        if (!(await writesInDaemon(params, context?.caller)))
          return writes['core.annotation.thread.reply'](params, context);
        const saved = await writeAnnotationsInDaemon((client) =>
          client.instruction('core.annotation.thread.reply', params),
        );
        if (!hasHostHandle(saved)) return saved;
        const { document } = await savedInMain(
          params.scope,
          context,
          async () =>
            (
              await inProcess['core.annotation.thread.get'](
                { scope: params.scope, threadId: params.threadId },
                context,
              )
            ).file,
        );
        return { resolved: saved.resolved, document };
      },
    },
    queries: {
      'core.annotation.document.get': (params, context) =>
        forBot(params)
          ? askForBot(params, 'read', context?.caller, (client, told) =>
              client.query('core.annotation.document.get', told),
            )
          : isDaemonRoutableCaller(context?.caller)
            ? readAnnotationsInDaemon(
                params.scope,
                params,
                (client) =>
                  client.query('core.annotation.document.get', params),
                async () =>
                  inProcess['core.annotation.document.get'](params, context),
                roots,
              )
            : inProcess['core.annotation.document.get'](params, context),
      'core.annotation.thread.get': (params, context) =>
        forBot(params)
          ? askForBot(params, 'read', context?.caller, (client, told) =>
              client.query('core.annotation.thread.get', told),
            )
          : isDaemonRoutableCaller(context?.caller)
            ? readAnnotationsInDaemon(
                params.scope,
                params,
                (client) => client.query('core.annotation.thread.get', params),
                async () =>
                  inProcess['core.annotation.thread.get'](params, context),
                roots,
              )
            : inProcess['core.annotation.thread.get'](params, context),
      'core.annotation.thread.list': (params, context) =>
        forBot(params)
          ? askForBot(params, 'read', context?.caller, (client, told) =>
              client.query('core.annotation.thread.list', told),
            )
          : isDaemonRoutableCaller(context?.caller)
            ? readAnnotationsInDaemon(
                params.scope,
                params,
                (client) => client.query('core.annotation.thread.list', params),
                async () =>
                  inProcess['core.annotation.thread.list'](params, context),
                roots,
              )
            : inProcess['core.annotation.thread.list'](params, context),
    },
  };
}
