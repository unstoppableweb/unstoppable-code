import { z } from 'zod';
import {
  IPC_CHANNELS,
  type ChatDelegationActivity,
  type ManagedDelegationMessageResult,
  type ManagedDelegationTreeResult,
  type ManagedDelegationTranscriptPageResult,
  type ManagedDelegationRootsResult,
  type ManagedDelegationWorktreeSummaryResult,
  type ManagedDelegationExtendLifetimeLimitResult,
  type ManagedDelegationLifetimeStatus,
  type ManagedDelegationPolicyCatalogResult,
  type ManagedDelegationChangesResult,
  type ManagedDelegationTranscriptResult,
  type ManagedDelegationStopAllResult,
  type ManagedDelegationStopResult,
} from '@canopy/desktop-shared/types';
import {
  listDelegationActivity,
  parseDelegationSessionKey,
  subscribeDelegationActivity,
  type DelegationActivityEntry,
} from '@canopy/core-runtime/node/agent/session';
import { validateId } from '../lib/validation';
import { sendToAllWindows } from '../lib/window-send';
import { requestDesktopSessionSnapshotInvalidation } from '../services/desktop-session-snapshot-invalidation';
import { registerIpcHandler } from './register';
import { managedDelegationLifetimeStatus } from '../agents/delegation/lifetime-status';
import {
  isRemoteBridgeSender,
  remoteBridgeIsOneWindow,
  resolveRemoteBridgeSender,
} from '../remote-control/host/bridge-window';
import { getWorkspaceType } from '../lib/workspace-registry';
import { isWorktreeObservationTarget } from '../lib/worktree-read-availability';
import { isLiveChatOfTask } from '../remote-control/host/live-chat-query';
import {
  pairedChatRequest,
  PairedChatRefusedError,
  pairedComputerHoldsGrant,
  pairedComputerMayUseChat,
  pairedTaskOpen,
  type PairedTaskTarget,
  readChatForPairedComputer,
  type PairedChatRequest,
  type PairedChatTarget,
  type RemoteChatRead,
} from '../remote-control/host/paired-chat-access';
import {
  cutPairedDelegateTranscript,
  cutPairedDelegateTree,
  cutPairedDelegateTranscriptPage,
} from '../remote-control/host/paired-chat-fields';
import type {
  CanopyCallerDescriptor,
  TranscriptTarget,
} from '@canopy/protocol/canopy-core';
import type { IpcMainInvokeEvent } from 'electron';
import {
  extendDelegationLifetimeLimitInDaemon,
  messageDelegationInDaemon,
  selectDaemonDelegationControl,
  stopAllDelegationsInDaemon,
  stopDelegationInDaemon,
} from '../canopy-runtime/daemon-delegation-control-route';
import { tryDaemonControl } from '../canopy-runtime/core-managed-delegation-adapter';
import {
  listDelegationActivityInDaemon,
  readDelegationChangesInDaemon,
  readDelegationLifetimeStatusInDaemon,
  readDelegationModelPolicyCatalogInDaemon,
  readDelegationRootsInDaemon,
  readDelegationTranscriptInDaemon,
  readDelegationTranscriptPageInDaemon,
  readDelegationTreeInDaemon,
  readDelegationWorktreeSummaryInDaemon,
  subscribeDaemonDelegationActivity,
  subscribeDaemonDelegationLifetime,
} from '../canopy-runtime/daemon-delegation-route';

function stopFailure(error: unknown): { ok: false; error: string } {
  return {
    ok: false,
    error:
      error instanceof Error && error.message
        ? error.message
        : "Couldn't stop the delegation.",
  };
}

const chatTargetSchema = z.object({
  projectId: z.string(),
  worktreeId: z.string(),
  chatId: z.string(),
});
const scopeSchema = z.object({ projectId: z.string(), worktreeId: z.string() });
const messageSchema = z.preprocess(
  (raw): unknown => {
    if (
      typeof raw === 'object' &&
      raw !== null &&
      'operation' in raw &&
      raw.operation === 'interrupt'
    )
      return { ...raw, message: undefined };
    return raw;
  },
  chatTargetSchema
    .extend({
      delegationId: z.string(),
      operation: z.enum(['follow_up', 'steer', 'interrupt']),
      message: z.string().max(32_768).optional(),
      operationId: z.string().uuid(),
    })
    .superRefine((value, context): void => {
      if (value.operation !== 'interrupt' && !value.message?.trim())
        context.addIssue({ code: 'custom', message: 'Enter a message.' });
    }),
);
const transcriptPageSchema = chatTargetSchema.extend({
  delegationId: z.string(),
  beforeSequence: z
    .number()
    .int()
    .nonnegative()
    .max(Number.MAX_SAFE_INTEGER)
    .optional(),
  limit: z.number().int().min(1).max(200).optional(),
  runGeneration: z
    .number()
    .int()
    .min(1)
    .max(Number.MAX_SAFE_INTEGER)
    .optional(),
  sinceRevision: z
    .number()
    .int()
    .nonnegative()
    .max(Number.MAX_SAFE_INTEGER)
    .optional(),
});
const stopSchema = chatTargetSchema.extend({ delegationId: z.string() });
const changesSchema = z.object({
  projectId: z.string(),
  worktreeId: z.string(),
  delegationId: z.string(),
  revision: z.string().regex(/^[a-f0-9]{40,64}$/),
});

function parseWorktreeRead(raw: unknown): z.infer<typeof changesSchema> {
  const parsed = changesSchema.safeParse(raw);
  if (!parsed.success) throw new Error('Invalid managed delegation request');
  const request = parsed.data;
  validateId(request.projectId, 'projectId');
  validateId(request.worktreeId, 'worktreeId');
  validateId(request.delegationId, 'delegationId');
  return request;
}

function worktreeReadArgs({
  projectId,
  worktreeId,
  delegationId,
  revision,
}: z.infer<typeof changesSchema>): [
  z.infer<typeof scopeSchema>,
  string,
  string,
  AbortSignal,
] {
  return [
    { projectId, worktreeId },
    delegationId,
    revision,
    AbortSignal.timeout(CHANGES_TIMEOUT_MS),
  ];
}

const transcriptSchema = chatTargetSchema.extend({
  delegationId: z.string().min(1).max(512),
  runGeneration: z.number().int().min(1),
  archivedContainerId: z.string().optional(),
  standaloneHistory: z.boolean().optional(),
});

const CHANGES_TIMEOUT_MS = 30_000;

interface ChatTarget {
  projectId: string;
  worktreeId: string;
  chatId: string;
}

function parseChatTarget(raw: unknown): ChatTarget {
  const parsed = chatTargetSchema.safeParse(raw);
  if (!parsed.success) throw new Error('Invalid managed delegation request');
  const { projectId, worktreeId, chatId } = parsed.data;
  validateId(projectId, 'projectId');
  validateId(worktreeId, 'worktreeId');
  validateId(chatId, 'chatId');
  return { projectId, worktreeId, chatId };
}

function toChatActivity(
  entry: DelegationActivityEntry,
): ChatDelegationActivity | null {
  const chat = parseDelegationSessionKey(entry.sessionKey);
  if (!chat) return null;
  return { ...chat, live: entry.live, queued: entry.queued };
}

function listChatDelegationActivity(): ChatDelegationActivity[] {
  return listDelegationActivity().flatMap((entry) => {
    const activity = toChatActivity(entry);
    return activity ? [activity] : [];
  });
}

async function isCodeTask(target: {
  projectId: string;
  worktreeId: string;
}): Promise<boolean> {
  const type = getWorkspaceType(target.projectId);
  return (
    (type === 'single-repo' || type === 'multi-repo') &&
    (await isWorktreeObservationTarget(target.projectId, target.worktreeId))
  );
}

export async function pairedDelegateReadAllowed(
  request: PairedChatRequest,
  target: PairedChatTarget,
): Promise<boolean> {
  return (
    pairedComputerHoldsGrant(request, 'core.chat.read') &&
    (!remoteBridgeIsOneWindow(request.sender) || (await isCodeTask(target))) &&
    (await pairedComputerMayUseChat(request, 'core.chat.read', target, {
      liveOnly: true,
    }))
  );
}

export async function pairedDelegationReadAllowed(
  sender: { id: number },
  target: { projectId: string; worktreeId: string; chatId: string },
  stream?: TranscriptTarget | null,
): Promise<boolean> {
  if (!remoteBridgeIsOneWindow(sender)) return true;
  if (!(await isCodeTask(target))) return false;
  return stream === undefined && (await isLiveChatOfTask(target));
}

let unsubscribeActivity: (() => void) | null = null;
let unsubscribeLifetime: (() => void) | null = null;
let unsubscribeDaemonLifetime: (() => void) | null = null;

function subscribeCombinedDelegationActivity(
  listener: (activity: ChatDelegationActivity | null) => void,
): () => void {
  const unsubscribeLocal = subscribeDelegationActivity((entry): void => {
    listener(toChatActivity(entry));
  });
  const unsubscribeDaemon = subscribeDaemonDelegationActivity((activity) => {
    listener(activity);
  });
  return () => {
    unsubscribeLocal();
    unsubscribeDaemon();
  };
}

export function registerManagedDelegationHandlers(
  resolveCaller?: (
    event: Pick<IpcMainInvokeEvent, 'sender' | 'senderFrame'>,
  ) => CanopyCallerDescriptor,
): void {
  const pairedReader = (
    event: IpcMainInvokeEvent,
    read?: RemoteChatRead,
  ): PairedChatRequest | null =>
    resolveCaller || isRemoteBridgeSender(event.sender)
      ? pairedChatRequest(
          event.sender,
          () => {
            if (!resolveCaller) throw new PairedChatRefusedError();
            return resolveCaller(event);
          },
          read,
        )
      : null;
  const assertTaskRead = (
    event: IpcMainInvokeEvent,
    scope: PairedTaskTarget,
  ): void => {
    if (
      !pairedTaskOpen(scope) &&
      (isRemoteBridgeSender(event.sender) || pairedReader(event))
    )
      throw new PairedChatRefusedError();
  };
  const readAllowed = (
    event: IpcMainInvokeEvent,
  ): {
    readonly paired: PairedChatRequest | null;
    readonly allowed: (target: PairedChatTarget) => Promise<boolean>;
  } => {
    const paired = pairedReader(event);
    return {
      paired,
      allowed: async (target) =>
        !pairedTaskOpen(target) && isRemoteBridgeSender(event.sender)
          ? false
          : paired
            ? pairedDelegateReadAllowed(paired, target)
            : pairedDelegationReadAllowed(event.sender, target),
    };
  };
  unsubscribeLifetime?.();
  unsubscribeDaemonLifetime?.();
  unsubscribeLifetime = managedDelegationLifetimeStatus.subscribe((scope) => {
    sendToAllWindows(IPC_CHANNELS.managedDelegationLifetimeChanged, scope);
  });
  unsubscribeDaemonLifetime = subscribeDaemonDelegationLifetime((scope) => {
    managedDelegationLifetimeStatus.changed(scope);
  });
  unsubscribeActivity?.();
  unsubscribeActivity = subscribeCombinedDelegationActivity(
    (activity): void => {
      if (activity)
        sendToAllWindows(
          IPC_CHANNELS.managedDelegationActivityChanged,
          activity,
        );
      requestDesktopSessionSnapshotInvalidation('delegation.activity');
    },
  );

  registerIpcHandler<[unknown], ManagedDelegationMessageResult>(
    IPC_CHANNELS.managedDelegationMessage,
    async (event, raw): Promise<ManagedDelegationMessageResult> => {
      let request: z.infer<typeof messageSchema>;
      try {
        request = messageSchema.parse(raw);
        parseChatTarget(request);
        validateId(request.delegationId, 'delegationId');
        validateId(request.operationId, 'operationId');
        assertTaskRead(event, request);
      } catch {
        return {
          ok: false,
          code: 'invalid_request',
          error: 'Invalid managed delegation request.',
        };
      }
      if (selectDaemonDelegationControl()) {
        const daemon = await tryDaemonControl(() =>
          messageDelegationInDaemon(request),
        );
        if (daemon) return daemon.value;
      }
      try {
        const { messageManagedDelegationForUser } =
          await import('../agents/delegation/service');
        return await messageManagedDelegationForUser(request);
      } catch {
        return {
          ok: false,
          code: 'failed',
          error: "Couldn't send the delegate's message.",
        };
      }
    },
  );
  registerIpcHandler<[unknown], ManagedDelegationTreeResult>(
    IPC_CHANNELS.managedDelegationTree,
    async (event, raw): Promise<ManagedDelegationTreeResult> => {
      let target: ChatTarget;
      try {
        target = parseChatTarget(raw);
      } catch {
        return { ok: false, error: 'Invalid managed delegation request.' };
      }
      const read = (): Promise<ManagedDelegationTreeResult> =>
        readDelegationTreeInDaemon(target, async () => {
          try {
            const { readManagedDelegationTreeForUser } =
              await import('../agents/delegation/service');
            return {
              ok: true,
              entries: await readManagedDelegationTreeForUser(target),
            };
          } catch {
            return { ok: false, error: "Couldn't read the delegation tree." };
          }
        });
      const refused = {
        ok: false,
        error: "Couldn't read the delegation tree.",
      } as const;
      try {
        if (!pairedTaskOpen(target) && isRemoteBridgeSender(event.sender))
          return refused;
        const paired = pairedReader(event, 'delegate-tree');
        if (!paired) return await read();
        const allowed = (): Promise<boolean> =>
          pairedComputerMayUseChat(paired, 'core.chat.read', target);
        if (!(await allowed())) return refused;
        const tree = await read();
        return (await allowed()) ? cutPairedDelegateTree(tree) : refused;
      } catch {
        return refused;
      }
    },
  );
  registerIpcHandler<[unknown], ManagedDelegationTranscriptPageResult>(
    IPC_CHANNELS.managedDelegationTranscriptPage,
    async (event, raw): Promise<ManagedDelegationTranscriptPageResult> => {
      let request: z.infer<typeof transcriptPageSchema>;
      try {
        request = transcriptPageSchema.parse(raw);
        parseChatTarget(request);
        validateId(request.delegationId, 'delegationId');
      } catch {
        return {
          ok: false,
          code: 'invalid_request',
          error: 'Invalid managed delegation request.',
        };
      }
      try {
        const { paired, allowed } = readAllowed(event);
        if (!(await allowed(request)))
          return {
            ok: false,
            code: 'not_found',
            error: 'The delegation was not found in this chat.',
          };
        const page = await readDelegationTranscriptPageInDaemon(
          request,
          async () => {
            const { readManagedDelegationTranscriptForUser } =
              await import('../agents/delegation/service');
            return readManagedDelegationTranscriptForUser(request);
          },
        );
        if (!(await allowed(request)))
          return {
            ok: false,
            code: 'not_found',
            error: 'The delegation was not found in this chat.',
          };
        return paired ? cutPairedDelegateTranscriptPage(page) : page;
      } catch {
        return {
          ok: false,
          code: 'failed',
          error: "Couldn't read the delegate's transcript.",
        };
      }
    },
  );
  registerIpcHandler<[unknown], ManagedDelegationRootsResult>(
    IPC_CHANNELS.managedDelegationRoots,
    async (event, raw): Promise<ManagedDelegationRootsResult> => {
      const scope = scopeSchema.parse(raw);
      validateId(scope.projectId, 'projectId');
      validateId(scope.worktreeId, 'worktreeId');
      assertTaskRead(event, scope);
      try {
        return await readDelegationRootsInDaemon(scope, async () => {
          const { readManagedDelegationRootsForUser } =
            await import('../agents/delegation/service');
          return readManagedDelegationRootsForUser(scope);
        });
      } catch {
        throw new Error("Couldn't read chats with delegations.");
      }
    },
  );
  registerIpcHandler<[], ManagedDelegationPolicyCatalogResult>(
    IPC_CHANNELS.managedDelegationModelPolicyCatalog,
    async (): Promise<ManagedDelegationPolicyCatalogResult> =>
      readDelegationModelPolicyCatalogInDaemon(async () => {
        try {
          const { buildManagedDelegationPolicyCatalog } =
            await import('../agents/delegation/model-policy');
          return { ok: true, catalog: buildManagedDelegationPolicyCatalog() };
        } catch {
          return { ok: false, error: "Couldn't load the model catalog." };
        }
      }),
  );
  registerIpcHandler<[unknown], ManagedDelegationLifetimeStatus>(
    IPC_CHANNELS.managedDelegationLifetimeStatus,
    async (event, raw): Promise<ManagedDelegationLifetimeStatus> => {
      let scope: z.infer<typeof scopeSchema>;
      try {
        scope = scopeSchema.parse(raw);
        validateId(scope.projectId, 'projectId');
        validateId(scope.worktreeId, 'worktreeId');
        assertTaskRead(event, scope);
      } catch {
        return { kind: 'error', reason: 'invalid_request' };
      }
      return readDelegationLifetimeStatusInDaemon(scope, async () => {
        const { getManagedDelegationLifetimeStatus } =
          await import('../agents/delegation/service');
        return getManagedDelegationLifetimeStatus(scope);
      });
    },
  );
  registerIpcHandler<[unknown], ManagedDelegationExtendLifetimeLimitResult>(
    IPC_CHANNELS.managedDelegationExtendLifetimeLimit,
    async (event, raw): Promise<ManagedDelegationExtendLifetimeLimitResult> => {
      let scope: z.infer<typeof scopeSchema>;
      try {
        scope = scopeSchema.parse(raw);
        validateId(scope.projectId, 'projectId');
        validateId(scope.worktreeId, 'worktreeId');
        assertTaskRead(event, scope);
      } catch {
        return { ok: false, reason: 'invalid_request' };
      }
      if (selectDaemonDelegationControl()) {
        const daemon = await tryDaemonControl(() =>
          extendDelegationLifetimeLimitInDaemon({
            projectId: scope.projectId,
            worktreeId: scope.worktreeId,
          }),
        );
        if (daemon) return daemon.value;
      }
      const { extendManagedDelegationLifetimeLimit } =
        await import('../agents/delegation/service');
      return extendManagedDelegationLifetimeLimit({
        projectId: scope.projectId,
        worktreeId: scope.worktreeId,
      });
    },
  );
  registerIpcHandler<[unknown], ManagedDelegationWorktreeSummaryResult>(
    IPC_CHANNELS.managedDelegationWorktreeSummary,
    async (event, raw): Promise<ManagedDelegationWorktreeSummaryResult> => {
      let request: z.infer<typeof changesSchema>;
      try {
        request = parseWorktreeRead(raw);
        assertTaskRead(event, request);
      } catch {
        return { ok: false, error: 'Invalid managed delegation request.' };
      }
      return readDelegationWorktreeSummaryInDaemon(
        request,
        async () => {
          const { readManagedDelegationWorktreeSummaryForUser } =
            await import('../agents/delegation/service');
          const summary = await readManagedDelegationWorktreeSummaryForUser(
            ...worktreeReadArgs(request),
          );
          return { ok: true, summary };
        },
        { failClosed: resolveRemoteBridgeSender(event.sender) === null },
      );
    },
  );

  registerIpcHandler<[], ChatDelegationActivity[]>(
    IPC_CHANNELS.managedDelegationActivityList,
    async (event): Promise<ChatDelegationActivity[]> => {
      const paired = pairedReader(event);
      const activity = await listDelegationActivityInDaemon(
        listChatDelegationActivity,
      );
      return paired ? activity.filter(pairedTaskOpen) : activity;
    },
  );

  registerIpcHandler<[unknown], ManagedDelegationStopResult>(
    IPC_CHANNELS.managedDelegationStop,
    async (event, raw): Promise<ManagedDelegationStopResult> => {
      const target = parseChatTarget(raw);
      assertTaskRead(event, target);
      const parsed = stopSchema.safeParse(raw);
      if (!parsed.success)
        throw new Error('Invalid managed delegation request');
      const { delegationId } = parsed.data;
      validateId(delegationId, 'delegationId');
      if (selectDaemonDelegationControl()) {
        const daemon = await tryDaemonControl(
          () => stopDelegationInDaemon(target, delegationId),
          { repeatable: true },
        );
        if (daemon) return daemon.value;
      }
      try {
        const { stopManagedDelegationForUser } =
          await import('../agents/delegation/service');
        const result = await stopManagedDelegationForUser(target, delegationId);
        return result.ok
          ? { ok: true }
          : { ok: false, error: result.error.message };
      } catch (error) {
        return stopFailure(error);
      }
    },
  );

  registerIpcHandler<[unknown], ManagedDelegationChangesResult>(
    IPC_CHANNELS.managedDelegationChanges,
    async (event, raw): Promise<ManagedDelegationChangesResult> => {
      const request = parseWorktreeRead(raw);
      assertTaskRead(event, request);
      return readDelegationChangesInDaemon(
        request,
        async () => {
          const { readManagedDelegationChangesForUser } =
            await import('../agents/delegation/service');
          const changes = await readManagedDelegationChangesForUser(
            ...worktreeReadArgs(request),
          );
          return { ok: true, changes };
        },
        { failClosed: resolveRemoteBridgeSender(event.sender) === null },
      );
    },
  );

  registerIpcHandler<[unknown], ManagedDelegationTranscriptResult>(
    IPC_CHANNELS.managedDelegationTranscript,
    async (event, raw): Promise<ManagedDelegationTranscriptResult> => {
      const target = parseChatTarget(raw);
      const parsed = transcriptSchema.safeParse(raw);
      if (!parsed.success)
        throw new Error('Invalid managed delegation request');
      const {
        delegationId,
        runGeneration,
        archivedContainerId,
        standaloneHistory,
      } = parsed.data;
      validateId(delegationId, 'delegationId');
      if (archivedContainerId !== undefined)
        validateId(archivedContainerId, 'archivedContainerId');
      try {
        const { paired, allowed } = readAllowed(event);
        const read = (): Promise<ManagedDelegationTranscriptResult> =>
          readDelegationTranscriptInDaemon(
            {
              ...target,
              delegationId,
              runGeneration,
              ...(archivedContainerId ? { archivedContainerId } : {}),
              ...(standaloneHistory ? { standaloneHistory } : {}),
            },
            async () => {
              const { getChatStateService } =
                await import('../services/chat-state-access');
              const items = await getChatStateService().readDelegationItems({
                ...target,
                delegationId,
                runGeneration,
                ...(archivedContainerId ? { archivedContainerId } : {}),
                ...(standaloneHistory ? { standaloneHistory } : {}),
              });
              return { ok: true, items };
            },
          );
        if (paired && !standaloneHistory && archivedContainerId !== undefined)
          return await readChatForPairedComputer({
            request: paired,
            chat: target,
            archivedOnly: true,
            archiveId: archivedContainerId,
            read,
            cut: cutPairedDelegateTranscript,
          });
        if ((paired && standaloneHistory) || !(await allowed(target)))
          return {
            ok: false,
            error: "Couldn't load the delegated task's transcript.",
          };
        const result = await read();
        if (!(await allowed(target)))
          return {
            ok: false,
            error: "Couldn't load the delegated task's transcript.",
          };
        return paired ? cutPairedDelegateTranscript(result) : result;
      } catch {
        return {
          ok: false,
          error: "Couldn't load the delegated task's transcript.",
        };
      }
    },
  );

  registerIpcHandler<[unknown], ManagedDelegationStopAllResult>(
    IPC_CHANNELS.managedDelegationStopAll,
    async (event, raw): Promise<ManagedDelegationStopAllResult> => {
      const target = parseChatTarget(raw);
      assertTaskRead(event, target);
      if (selectDaemonDelegationControl()) {
        const daemon = await tryDaemonControl(
          () => stopAllDelegationsInDaemon(target),
          { repeatable: true },
        );
        if (daemon) return daemon.value;
      }
      try {
        const { stopAllManagedDelegationsForUser } =
          await import('../agents/delegation/service');
        const result = await stopAllManagedDelegationsForUser(target);
        return result.ok
          ? { ok: true, stopped: result.value.stopped }
          : { ok: false, error: result.error.message };
      } catch (error) {
        return stopFailure(error);
      }
    },
  );
}
