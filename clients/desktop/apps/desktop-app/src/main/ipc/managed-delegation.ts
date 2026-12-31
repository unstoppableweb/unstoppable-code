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
  remoteBridgeIsOneWindow,
  resolveRemoteBridgeSender,
} from '../remote-control/host/bridge-window';
import { getWorkspaceType } from '../lib/workspace-registry';
import { isWorktreeObservationTarget } from '../lib/worktree-read-availability';
import type { TranscriptTarget } from '@canopy/protocol/canopy-core';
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

/**
 * Managed delegation IPC registration: the nine read queries and two change
 * broadcasts route to core-daemon on macOS, Linux and Windows via
 * `daemon-delegation-route.ts`. Worktree reads fail closed on outages for
 * this computer's own windows and retain the bridge fallback. The four
 * user control handlers (`message`, `stop`, `stop-all`,
 * `extend-lifetime-limit`) route to `core-daemon` (`core.managedDelegation.*`,
 * CAN-9909) via `daemon-delegation-control-route.ts` where it is selected;
 * otherwise, or when the daemon or its owner is unavailable, they load the
 * delegation service in process, as before.
 */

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

/** How long a change listing may take before it is abandoned. */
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

/**
 * Whether a caller may read a delegate's transcript through this chat
 * (CAN-9185). A one-window paired window reads only through a live chat of
 * a code task, never an archived one, and an unknown task or chat is refused
 * before chat state or the delegation service keeps anything for it. This computer's own windows and
 * every other Remote Control controller read as before.
 */
export async function pairedDelegationReadAllowed(
  sender: { id: number },
  target: { projectId: string; worktreeId: string; chatId: string },
  /** A child page read's target: it must be a registered stream (CAN-9561). */
  stream?: TranscriptTarget | null,
): Promise<boolean> {
  if (!remoteBridgeIsOneWindow(sender)) return true;
  // Only a code task this computer has: chat state sets up storage for a
  // scope it doesn't know, so an unknown project is refused before it.
  const type = getWorkspaceType(target.projectId);
  if (type !== 'single-repo' && type !== 'multi-repo') return false;
  // ...and a worktree of it, read from its list, before chat state keeps a
  // scope entry for one it doesn't have.
  if (!(await isWorktreeObservationTarget(target.projectId, target.worktreeId)))
    return false;
  const { getChatStateService } =
    await import('../services/chat-state-service');
  const chatState = getChatStateService();
  const scope = { projectId: target.projectId, worktreeId: target.worktreeId };
  const { tabs } = await chatState.getCompatibilityTabs(
    scope,
    // The live tab list only: no chat's transcript page is read for it.
    { chatIds: [] },
  );
  if (!tabs.some((tab) => tab.id === target.chatId)) return false;
  // A generation without a registered stream would fall to the legacy
  // reader's whole-parent scan under the scope's queue (CAN-9561).
  if (stream === undefined) return true;
  return (
    stream?.kind === 'delegation' &&
    stream.chatId === target.chatId &&
    (await chatState.hasRegisteredChildStream(scope, stream))
  );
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

export function registerManagedDelegationHandlers(): void {
  unsubscribeLifetime?.();
  unsubscribeDaemonLifetime?.();
  unsubscribeLifetime = managedDelegationLifetimeStatus.subscribe((scope) => {
    sendToAllWindows(IPC_CHANNELS.managedDelegationLifetimeChanged, scope);
  });
  unsubscribeDaemonLifetime = subscribeDaemonDelegationLifetime((scope) => {
    managedDelegationLifetimeStatus.changed(scope);
  });
  // Registration replaces handlers; replace the broadcast subscription too.
  unsubscribeActivity?.();
  unsubscribeActivity = subscribeCombinedDelegationActivity(
    (activity): void => {
      if (activity)
        sendToAllWindows(
          IPC_CHANNELS.managedDelegationActivityChanged,
          activity,
        );
      // The shared sidebar reads its rows' working state from the desktop
      // session snapshot. The runtime-status service that also watches this
      // activity runs only while a Remote Control session is active, so re-pull
      // the snapshot here or a row stays working after its delegates finish.
      requestDesktopSessionSnapshotInvalidation('delegation.activity');
    },
  );

  registerIpcHandler<[unknown], ManagedDelegationMessageResult>(
    IPC_CHANNELS.managedDelegationMessage,
    async (_event, raw): Promise<ManagedDelegationMessageResult> => {
      let request: z.infer<typeof messageSchema>;
      try {
        request = messageSchema.parse(raw);
        parseChatTarget(request);
        validateId(request.delegationId, 'delegationId');
        validateId(request.operationId, 'operationId');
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
    async (_event, raw): Promise<ManagedDelegationTreeResult> => {
      let target: ChatTarget;
      try {
        target = parseChatTarget(raw);
      } catch {
        return { ok: false, error: 'Invalid managed delegation request.' };
      }
      return readDelegationTreeInDaemon(target, async () => {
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
        if (!(await pairedDelegationReadAllowed(event.sender, request)))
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
        // Checked again after the read: a chat archived during it reads
        // nothing for a one-window window (CAN-9435).
        if (!(await pairedDelegationReadAllowed(event.sender, request)))
          return {
            ok: false,
            code: 'not_found',
            error: 'The delegation was not found in this chat.',
          };
        return page;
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
    async (_event, raw): Promise<ManagedDelegationRootsResult> => {
      const scope = scopeSchema.parse(raw);
      validateId(scope.projectId, 'projectId');
      validateId(scope.worktreeId, 'worktreeId');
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
  // Settings read for Allowed models: cached registry and auth facts only;
  // never starts a provider or allocates a billing route.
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
    async (_event, raw): Promise<ManagedDelegationLifetimeStatus> => {
      let scope: z.infer<typeof scopeSchema>;
      try {
        scope = scopeSchema.parse(raw);
        validateId(scope.projectId, 'projectId');
        validateId(scope.worktreeId, 'worktreeId');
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
    async (
      _event,
      raw,
    ): Promise<ManagedDelegationExtendLifetimeLimitResult> => {
      let scope: z.infer<typeof scopeSchema>;
      try {
        scope = scopeSchema.parse(raw);
        validateId(scope.projectId, 'projectId');
        validateId(scope.worktreeId, 'worktreeId');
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
    (): Promise<ChatDelegationActivity[]> =>
      listDelegationActivityInDaemon(listChatDelegationActivity),
  );

  registerIpcHandler<[unknown], ManagedDelegationStopResult>(
    IPC_CHANNELS.managedDelegationStop,
    async (_event, raw): Promise<ManagedDelegationStopResult> => {
      const target = parseChatTarget(raw);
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
        // Deferred local import: registering these handlers must not pull the
        // delegation service's import graph into this module's.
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
        if (!(await pairedDelegationReadAllowed(event.sender, target)))
          return {
            ok: false,
            error: "Couldn't load the delegated task's transcript.",
          };
        const result = await readDelegationTranscriptInDaemon(
          {
            ...target,
            delegationId,
            runGeneration,
            ...(archivedContainerId ? { archivedContainerId } : {}),
            ...(standaloneHistory ? { standaloneHistory } : {}),
          },
          async () => {
            // Chat state, not the delegation service, owns delegate logs; load it
            // on demand like the other handlers load the service.
            const { getChatStateService } =
              await import('../services/chat-state-service');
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
        // Checked again after the read, as for a page (CAN-9435).
        if (!(await pairedDelegationReadAllowed(event.sender, target)))
          return {
            ok: false,
            error: "Couldn't load the delegated task's transcript.",
          };
        return result;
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
    async (_event, raw): Promise<ManagedDelegationStopAllResult> => {
      const target = parseChatTarget(raw);
      if (selectDaemonDelegationControl()) {
        const daemon = await tryDaemonControl(
          () => stopAllDelegationsInDaemon(target),
          { repeatable: true },
        );
        if (daemon) return daemon.value;
      }
      try {
        // Same deferred service load as the single stop above.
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
