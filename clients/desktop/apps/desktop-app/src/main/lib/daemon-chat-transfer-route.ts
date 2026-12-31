import { CanopyClientError } from '@canopy/core-client';
import {
  CanopyOperationError,
  type CanopyHandlerContext,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import type {
  ChatSessionCloudExportDeleteResponse,
  ChatSessionImportedEvent,
  ChatSessionCloudExportListRequest,
  ChatSessionCloudExportListResponse,
  ChatTabsFile,
} from '@canopy/desktop-shared/types';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  CoreChatTransferDesktopDestinationSchema,
  type CORE_CHAT_TRANSFER_INSTRUCTION_DEFINITIONS,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import type { CloudAccountDaemonRoute } from '../canopy-runtime/daemon-cloud-account-cutover';
import {
  DAEMON_DOMAIN_IDS,
  getDaemonDomainRoute,
} from '../canopy-runtime/electron-daemon-runtime-client';
import {
  daemonUnreachableReason,
  isElectronDaemonPreForwardRefusal,
  isElectronDaemonRefusal,
  markUnreachable,
} from '../canopy-runtime/electron-daemon-connection';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from '../canopy-runtime/electron-daemon-access';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import { scopedRemovalCheck } from '../canopy-runtime/removal-check-scope';
import { ChatSendAuthorizationRevokedError } from '../services/chat-dispatch-authorization';
import { isGuestAccount } from '@canopy/desktop-shared/lib/guest-account';
import { isCanopyCloudSessionExpired } from '../canopy-cloud/session-status';
import { isChatStateConstructionAdmitted } from '../services/chat-state-construction-gate';
import {
  loadCanopyCloudAccountPublicState,
  peekCanopyCloudAccount,
  peekCanopyCloudAccountId,
} from './canopy-cloud-account-store';
import { daemonHostPlatform } from './daemon-mcp-curated-route';
import { logMainProcessWarn } from './main-process-logging';
import type { readWorktreeStart } from './failed-automation-worktree';
import { getDataDir, getWorktreeDir, isSameDataRoot } from './paths';

export const DAEMON_CHAT_TRANSFER_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

const owner = new AbortController();

const fail = (
  kind: 'unavailable' | 'unauthenticated' | 'failed_precondition',
): CanopyOperationError =>
  new CanopyOperationError({
    kind,
    message: {
      unavailable:
        "The app's background service is unavailable. Try again in a moment.",
      unauthenticated: 'Sign in to transfer chat sessions.',
      failed_precondition: 'The signed-in account changed. Try again.',
    }[kind],
    retry: { kind: 'never' },
  });
const outage = (): CanopyOperationError => fail('unavailable');

export async function resolveChatTransferSignedInAccountId(): Promise<string> {
  let entry:
    | (NonNullable<Parameters<typeof isGuestAccount>[0]> & {
        account?: { id?: string } | null;
      })
    | null = peekCanopyCloudAccount();
  if (peekCanopyCloudAccountId() === undefined) {
    const state = await loadCanopyCloudAccountPublicState().catch(() => null);
    if (!state || (state.read && state.read !== 'ok')) throw outage();
    entry = state;
  }
  const accountId = isGuestAccount(entry) ? undefined : entry?.account?.id;
  if (!accountId) throw fail('unauthenticated');
  return accountId;
}

async function admit(
  session: ElectronDaemonClient,
  accountId: string,
): Promise<void> {
  const route = getDaemonDomainRoute<CloudAccountDaemonRoute>(
    DAEMON_DOMAIN_IDS.cloudAccount,
  );
  const admitted = await route?.admissionIdentity(session);
  if (session.signal.aborted) throw outage();
  if (admitted === accountId) return;
  if (admitted) throw fail('failed_precondition');
  const entry = peekCanopyCloudAccount();
  if (
    route?.admissionRefused(session) &&
    entry?.account?.id === accountId &&
    isCanopyCloudSessionExpired(entry)
  )
    throw fail('unauthenticated');
  throw outage();
}

async function callDaemonChatTransfer<T>(
  grant: 'core.chat.read' | 'core.chat.write',
  run: (
    session: ElectronDaemonClient,
    metadata: { expectedCloudAccountId: string },
  ) => Promise<T>,
  callerAccountId?: string,
): Promise<T> {
  const platform = daemonHostPlatform();
  if (
    platform === null ||
    !DAEMON_CHAT_TRANSFER_PLATFORMS[platform] ||
    getElectronDaemonHealth().isLatched()
  )
    throw outage();
  const expectedCloudAccountId = await resolveChatTransferSignedInAccountId();
  if (
    callerAccountId !== undefined &&
    callerAccountId !== expectedCloudAccountId
  )
    throw fail('failed_precondition');
  try {
    let context: { authorityId: string; canonicalDataRoot: string };
    try {
      context = await getElectronDaemonFilesContext();
    } catch (error) {
      throw markUnreachable(error, 'host_unavailable');
    }
    if (!(await isSameDataRoot(context.canonicalDataRoot, getDataDir())))
      throw outage();
    const caller: CanopyCallerDescriptor = {
      principalId: 'local-desktop-user',
      clientInstanceId: 'electron-main:chat-transfer',
      authorityId: context.authorityId,
      interfaceKind: 'desktop',
      grants: [grant],
    };
    const session = (
      await getElectronDaemonConnections().get(caller, owner.signal)
    ).client;
    const key = peekCanopyCloudAccount()?.apiKey;
    const replaced = (): boolean =>
      key !== undefined && peekCanopyCloudAccount()?.apiKey !== key;
    await admit(session, expectedCloudAccountId);
    try {
      const result = await run(session, { expectedCloudAccountId });
      if (grant === 'core.chat.read' && replaced())
        throw fail('failed_precondition');
      return result;
    } catch (error) {
      const doubt =
        (error instanceof CanopyOperationError ||
          error instanceof CanopyClientError) &&
        error.payload.retry.kind === 'same_idempotency_key';
      if (replaced() && !doubt) throw fail('failed_precondition');
      throw session.signal.aborted && !owner.signal.aborted
        ? markUnreachable(error, 'connection_lost')
        : error;
    }
  } catch (error) {
    if (
      error instanceof CanopyOperationError ||
      error instanceof ChatSendAuthorizationRevokedError
    )
      throw error;
    if (
      daemonUnreachableReason(error) !== null ||
      isElectronDaemonRefusal(error) ||
      !(error instanceof CanopyClientError)
    )
      throw outage();
    throw new CanopyOperationError(error.payload, error);
  }
}

export function listChatTransfersInDaemon(
  request: ChatSessionCloudExportListRequest,
): Promise<ChatSessionCloudExportListResponse> {
  return callDaemonChatTransfer('core.chat.read', async (session, metadata) => {
    const moved = (): boolean => {
      const now = peekCanopyCloudAccountId();
      return now !== undefined && now !== metadata.expectedCloudAccountId;
    };
    const result = await session
      .query(
        'core.chat.transfer.list',
        {
          ...(request.q === undefined ? {} : { query: request.q }),
          ...(request.cursor ? { cursor: request.cursor } : {}),
          ...(request.limit === undefined ? {} : { limit: request.limit }),
        },
        { signal: session.signal, metadata },
      )
      .catch((error: unknown) => {
        throw moved() ? fail('failed_precondition') : error;
      });
    if (moved()) throw fail('failed_precondition');
    return {
      data: result.transfers.map(({ transferId, ...rest }) => ({
        id: transferId,
        ...rest,
      })),
      nextCursor: result.nextCursor,
    };
  });
}

const inDoubt = (more = ''): CanopyOperationError =>
  new CanopyOperationError({
    kind: 'unavailable',
    message:
      "The app's background service did not answer. Try again in a moment." +
      more,
    retry: { kind: 'same_idempotency_key' },
  });

export function deleteChatTransferInDaemon(
  exportId: string,
  idempotencyKey: string,
  options: {
    readonly signal?: AbortSignal;
    readonly expectedCloudAccountId?: string;
  } = {},
): Promise<ChatSessionCloudExportDeleteResponse> {
  const { signal, expectedCloudAccountId } = options;
  const assertCanRemove = scopedRemovalCheck();
  return callDaemonChatTransfer(
    'core.chat.write',
    async (session, metadata) => {
      if (signal?.aborted)
        throw new CanopyOperationError({
          kind: 'cancelled',
          message: 'The chat session delete was cancelled.',
          retry: { kind: 'never' },
        });
      const moved = (): boolean => {
        const now = peekCanopyCloudAccountId();
        return now !== undefined && now !== metadata.expectedCloudAccountId;
      };
      assertCanRemove?.();
      await session
        .instruction(
          'core.chat.transfer.delete',
          { transferId: exportId, _meta: { idempotencyKey } },
          { signal: session.signal, metadata: { ...metadata, idempotencyKey } },
        )
        .catch((error: unknown) => {
          if (isElectronDaemonPreForwardRefusal(error)) throw outage();
          if (
            !(error instanceof CanopyClientError) ||
            daemonUnreachableReason(error) !== null ||
            isElectronDaemonRefusal(error) ||
            session.signal.aborted
          )
            throw inDoubt();
          if (error.payload.retry.kind === 'same_idempotency_key') throw error;
          if (moved()) throw fail('failed_precondition');
          throw error;
        });
      return { deleted: true };
    },
    expectedCloudAccountId,
  );
}

type TransferDefinitions = typeof CORE_CHAT_TRANSFER_INSTRUCTION_DEFINITIONS;
function transferKey(context: CanopyHandlerContext, key: string): string {
  return (
    'chat-transfer:' +
    createHash('sha256')
      .update(JSON.stringify([context.caller.principalId, key]))
      .digest('hex')
  );
}

function checkTransfer(context: CanopyHandlerContext): void {
  if (context.signal.aborted)
    throw new CanopyOperationError({
      kind: 'cancelled',
      message: 'The chat transfer was cancelled.',
      retry: { kind: 'never' },
    });
}

export function exportChatSessionInDaemon(
  params: ReturnType<
    TransferDefinitions['core.chat.transfer.export']['params']['parse']
  >,
  context: CanopyHandlerContext,
): Promise<
  ReturnType<
    TransferDefinitions['core.chat.transfer.export']['result']['parse']
  >
> {
  return callDaemonChatTransfer(
    'core.chat.write',
    async (session, metadata) => {
      checkTransfer(context);
      const idempotencyKey = transferKey(context, params._meta.idempotencyKey);
      const result = await session.instruction(
        'core.chat.transfer.export',
        { ...params, _meta: { idempotencyKey } },
        { signal: session.signal, metadata: { ...metadata, idempotencyKey } },
      );

      return result;
    },
    context.metadata.expectedCloudAccountId,
  );
}

export function inspectChatSessionInDaemon(
  params: ReturnType<
    TransferDefinitions['core.chat.transfer.import.inspect']['params']['parse']
  >,
  context: CanopyHandlerContext,
): Promise<
  ReturnType<
    TransferDefinitions['core.chat.transfer.import.inspect']['result']['parse']
  >
> {
  return callDaemonChatTransfer(
    'core.chat.write',
    async (session, metadata) => {
      checkTransfer(context);

      const result = await session.instruction(
        'core.chat.transfer.import.inspect',
        params,
        { signal: session.signal, metadata },
      );
      if (peekCanopyCloudAccountId() !== metadata.expectedCloudAccountId)
        throw fail('failed_precondition');
      return result;
    },
    context.metadata.expectedCloudAccountId,
  );
}

type Imported = ReturnType<
  TransferDefinitions['core.chat.transfer.import']['result']['parse']
>;

type DesktopDestination = ReturnType<
  (typeof CoreChatTransferDesktopDestinationSchema)['parse']
>;

function desktopDestination(error: unknown): DesktopDestination | undefined {
  if (!(error instanceof CanopyClientError)) return undefined;
  const { kind, details } = error.payload;
  if (kind !== 'capability_unavailable') return undefined;
  return CoreChatTransferDesktopDestinationSchema.safeParse(details).data;
}

type WorktreeStart = Awaited<ReturnType<typeof readWorktreeStart>>;

const transferFailed = (message: string): Error =>
  new CanopyOperationError({
    kind: 'failed_precondition',
    code: 'core.chat.transfer.failed',
    message,
    retry: { kind: 'never' },
  });

async function createImportWorktree(
  workspaceId: string,
  existingBranch: string | undefined,
  idempotencyKey: string,
  startCommits: Map<string, string>,
): Promise<{ status: string; worktreeId?: string }> {
  const { getActiveDesktopRuntime } =
    await import('../canopy-runtime/desktop-runtime');
  const { LOCAL_DESKTOP_AUTHORITY_ID } =
    await import('../canopy-runtime/desktop-runtime-identity');
  const { withUnannouncedWorktreeCreate } =
    await import('./workspace-lifecycle-host');
  return withUnannouncedWorktreeCreate(
    () =>
      getActiveDesktopRuntime().instruction(
        'core.worktree.create',
        {
          workspaceId,
          ...(existingBranch !== undefined && { existingBranch }),
          _meta: { idempotencyKey },
        },
        {
          caller: {
            principalId: 'local-desktop-user',
            clientInstanceId: 'desktop-main-session-transfer',
            authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
            interfaceKind: 'desktop',
            grants: ['core.worktree.write'],
          },
          metadata: { idempotencyKey },
        },
      ),
    startCommits,
  ).catch((error: unknown) => {
    throw transferFailed(
      error instanceof CanopyOperationError
        ? error.payload.message
        : 'The worktree for this session could not be created.',
    );
  });
}

async function removeImportWorktree(
  workspaceId: string,
  worktreeId: string,
  start: WorktreeStart,
  existingBranch: string | undefined,
): Promise<boolean> {
  try {
    const { archiveMultiRepoWorktree } = await import('./worktree-service');
    await archiveMultiRepoWorktree({
      archiveTrigger: 'import',
      sourceAdmission: 'untouched',
      workspaceId,
      worktreeId,
      ...start,
      allowMissingRow: true,
      retainAsArchivedContainer: false,
      deleteBranch: existingBranch === undefined,
    });
    return true;
  } catch (error) {
    logMainProcessWarn(
      '[chat-transfer] Kept the worktree of a failed import',
      error,
    );
    return false;
  }
}

function placeOf(workspaceId: string, worktreeId: string): string {
  try {
    return 'at ' + getWorktreeDir(workspaceId, worktreeId);
  } catch {
    return 'in this project';
  }
}

function keptImport(error: unknown, kept: string): CanopyOperationError {
  const reason =
    error instanceof CanopyOperationError || error instanceof CanopyClientError
      ? error.payload.message
      : 'The session could not be imported.';
  return new CanopyOperationError(
    {
      kind: 'failed_precondition',
      code: 'core.chat.transfer.failed',
      message: reason + kept,
      details: { reason: 'destination-in-use' },
      retry: { kind: 'never' },
    },
    error,
  );
}

async function importIntoDesktopWorktree(
  call: {
    readonly workspaceId: string;
    readonly key: string;
    readonly context: CanopyHandlerContext;
    readonly session: ElectronDaemonClient;
  },
  { existingBranch, warnings }: DesktopDestination,
  send: (worktreeId: string) => Promise<Imported>,
): Promise<Imported> {
  const { workspaceId, key, context, session } = call;
  const { announceWorkspaceChange } =
    await import('./workspace-lifecycle-host');
  const startCommits = new Map<string, string>();
  const { status, worktreeId } = await createImportWorktree(
    workspaceId,
    existingBranch,
    key + ':worktree',
    startCommits,
  );
  const start: WorktreeStart =
    worktreeId === undefined
      ? {}
      : await import('./failed-automation-worktree')
          .then((module) =>
            module.readWorktreeStart(
              workspaceId,
              worktreeId,
              startCommits,
              existingBranch !== undefined,
            ),
          )
          .catch(() => ({}));
  try {
    if (status !== 'completed' || worktreeId === undefined)
      throw transferFailed(
        'The project root needs repair before a session can be imported.',
      );
    checkTransfer(context);
    const result = await send(worktreeId);
    const all = new Set([...warnings, ...result.warnings]);
    return { ...result, warnings: [...all].slice(0, 1000) };
  } catch (error) {
    if (worktreeId === undefined || destinationInUse(error)) throw error;
    const kept = ` The new worktree was kept ${placeOf(workspaceId, worktreeId)}`;
    if (answerLost(error, session)) throw inDoubt(`${kept}.`);
    if (
      await removeImportWorktree(workspaceId, worktreeId, start, existingBranch)
    )
      throw error;
    throw keptImport(error, `${kept}, because it may hold someone's work.`);
  } finally {
    announceWorkspaceChange(workspaceId);
  }
}

const destinationInUse = (error: unknown): boolean =>
  error instanceof CanopyClientError &&
  z
    .object({ reason: z.literal('destination-in-use') })
    .safeParse(error.payload.details).success;

const UNSETTLED_KINDS = new Set(['cancelled', 'deadline_exceeded', 'internal']);

function answerLost(error: unknown, session: ElectronDaemonClient): boolean {
  return (
    !(error instanceof CanopyOperationError) &&
    !isElectronDaemonPreForwardRefusal(error) &&
    (!(error instanceof CanopyClientError) ||
      UNSETTLED_KINDS.has(error.payload.kind) ||
      daemonUnreachableReason(error) !== null ||
      isElectronDaemonRefusal(error) ||
      session.signal.aborted)
  );
}

export function importChatSessionInDaemon(
  params: ReturnType<
    TransferDefinitions['core.chat.transfer.import']['params']['parse']
  >,
  context: CanopyHandlerContext,
): Promise<Imported> {
  return callDaemonChatTransfer(
    'core.chat.write',
    async (session, metadata) => {
      checkTransfer(context);
      const key = transferKey(context, params._meta.idempotencyKey);
      const send = (
        idempotencyKey: string,
        worktreeId?: string,
      ): Promise<Imported> =>
        session.instruction(
          'core.chat.transfer.import',
          {
            ...params,
            ...(worktreeId !== undefined && { worktreeId }),
            _meta: { idempotencyKey },
          },
          { signal: session.signal, metadata: { ...metadata, idempotencyKey } },
        );
      const result = await send(key).catch(async (error: unknown) => {
        const needed = desktopDestination(error);
        if (!needed) {
          if (destinationInUse(error))
            (
              await import('./workspace-lifecycle-host')
            ).announceWorkspaceChange(params.workspaceId);
          throw error;
        }
        return importIntoDesktopWorktree(
          { workspaceId: params.workspaceId, key, context, session },
          needed,
          (worktreeId) => send(key + ':destination', worktreeId),
        );
      });

      if (peekCanopyCloudAccountId() === metadata.expectedCloudAccountId) {
        await finishImport(result);
      }
      return result;
    },
    context.metadata.expectedCloudAccountId,
  );
}

export function discardChatSessionInDaemon(
  params: ReturnType<
    TransferDefinitions['core.chat.transfer.import.discard']['params']['parse']
  >,
  context: CanopyHandlerContext,
): Promise<
  ReturnType<
    TransferDefinitions['core.chat.transfer.import.discard']['result']['parse']
  >
> {
  const assertCanRemove = scopedRemovalCheck();
  return callDaemonChatTransfer(
    'core.chat.write',
    async (session, metadata) => {
      checkTransfer(context);
      const idempotencyKey = transferKey(context, params._meta.idempotencyKey);
      assertCanRemove?.();
      const result = await session.instruction(
        'core.chat.transfer.import.discard',
        { ...params, _meta: { idempotencyKey } },
        { signal: session.signal, metadata: { ...metadata, idempotencyKey } },
      );

      return result;
    },
    context.metadata.expectedCloudAccountId,
  );
}

type CommittedImport = Pick<
  ChatSessionImportedEvent,
  'projectId' | 'worktreeId' | 'chatId'
> & {
  readonly revision?: number;
};

const STEP_RETRY_DELAYS_MS = [250, 1_000];
const finished = new Map<string, Promise<void>>();

function once(step: string, run: () => Promise<void>): Promise<void> {
  const known = finished.get(step);
  if (known) return known;
  const attempt = async (tried: number): Promise<void> => {
    try {
      await run();
    } catch (error) {
      const delay = STEP_RETRY_DELAYS_MS[tried];
      if (delay === undefined) throw error;
      await new Promise((resolve) => setTimeout(resolve, delay));
      await attempt(tried + 1);
    }
  };
  const started = attempt(0).catch((error: unknown) => {
    finished.delete(step);
    logMainProcessWarn(
      '[chat-transfer] Could not finish an imported chat',
      error,
    );
  });
  finished.set(step, started);
  return started;
}

async function finishImport(committed: CommittedImport): Promise<void> {
  const id = JSON.stringify([
    committed.projectId,
    committed.worktreeId,
    committed.chatId,
  ]);
  await Promise.all([
    once('setup:' + id, () => startImportSetup(committed)),
    once('window:' + id, () => showImportedChat(committed)),
  ]);
}

async function readImportedTab({
  projectId,
  worktreeId,
  chatId,
  revision,
}: CommittedImport): Promise<ChatSessionImportedEvent['tab']> {
  const found = (tabs: ChatTabsFile): ChatSessionImportedEvent['tab'] => {
    const tab = tabs.tabs.find((candidate) => candidate.id === chatId);
    if (!tab) throw new Error('The imported chat is not in its worktree yet.');
    return tab;
  };
  if (!isChatStateConstructionAdmitted()) {
    const { readSessionChatScope } =
      await import('../services/session-chat-scope-reads');
    const { tabsFile } = await readSessionChatScope(
      projectId,
      worktreeId,
      undefined,
      { askOnce: true },
    );
    if (revision !== undefined && (tabsFile.revision ?? 0) < revision)
      throw new Error('The chat snapshot is older than the import.');
    return found(tabsFile);
  }
  const { readChatTabsFile, readChatTabsFileAt, readChatTranscript } =
    await import('./chat-tabs-reader');
  const tab = found(
    revision === undefined
      ? await readChatTabsFile(projectId, worktreeId)
      : await readChatTabsFileAt(projectId, worktreeId, revision),
  );
  const messages = await readChatTranscript(
    projectId,
    worktreeId,
    chatId,
    true,
    { inlineDelegationChildren: true },
  );
  return { ...tab, messages };
}

async function showImportedChat(committed: CommittedImport): Promise<void> {
  const { projectId, worktreeId, chatId } = committed;
  const tab = await readImportedTab(committed);
  const { getMainWindow } = await import('./main-window-focus');
  const { sendToWindowDetailed } = await import('./window-send');
  const { IPC_CHANNELS } = await import('@canopy/desktop-shared/types');
  const event: ChatSessionImportedEvent = {
    projectId,
    worktreeId,
    chatId,
    activateTab: true,
    tab,
  };
  const sent = sendToWindowDetailed(
    getMainWindow(),
    IPC_CHANNELS.chatSessionImported,
    event,
  );
  if (
    !sent.delivered &&
    sent.reason !== 'no_window' &&
    sent.reason !== 'window_destroyed'
  )
    throw new Error('The window did not receive the imported chat.');
}

async function startImportSetup({
  projectId,
  worktreeId,
}: CommittedImport): Promise<void> {
  const { readAllSidebarItems } = await import('./sidebar-items');
  const { getMainWindow } = await import('./main-window-focus');
  const { items } = await readAllSidebarItems();
  const workspace = items.find((item) => item.id === projectId);
  if (!workspace) throw new Error('The project could not be read.');
  if (workspace.type === 'single-repo') {
    const { startProjectWorktreePostCreateSetup } =
      await import('./project-worktree-runtime');
    void startProjectWorktreePostCreateSetup({
      projectId,
      worktreeId,
      project: {
        repoPath: workspace.repoPath,
        ...(workspace.scripts && { scripts: workspace.scripts }),
      },
      getWindow: getMainWindow,
    });
  } else if (workspace.type === 'multi-repo') {
    const { startWorkspaceWorktreePostCreateSetup } =
      await import('./workspace-worktree-runtime');
    void startWorkspaceWorktreePostCreateSetup({
      workspaceId: projectId,
      worktreeId,
      repos: workspace.repos,
      getWindow: getMainWindow,
    });
  }
}
