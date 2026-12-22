import { randomUUID } from 'node:crypto';
import { BrowserWindow } from 'electron';
import {
  IPC_CHANNELS,
  type CoworkWorkEntryCreateRequest,
  type CoworkWorkEntryCreateResponse,
} from '@canopy/desktop-shared/types';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { CanopyClientError } from '@canopy/core-client';
import { isCanopyAnswer } from '@canopy/core-client/outcome';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  CoreWorkEntryCreateResultSchema,
  CoreWorkEntryDeleteResultSchema,
  CoreWorkEntryListResultSchema,
  CoreWorkEntryReorderResultSchema,
  CoreWorkEntryUpdateResultSchema,
  type CoreWorkEntryListResult,
  type CoreWorkEntryReorderResult,
  type CoreWorkEntryUpdateParams,
} from '@canopy/protocol/canopy-core';
import {
  inspectWorkEntryReuse,
  projectCreatedWorkEntry,
  forgetRemovedWorkEntry,
  notifyWorkEntryListChanged,
  readWorkEntriesFileStrict,
  readWorkEntryRegistryRevision,
  readWorkEntryRegistryRowState,
  probeWorkEntryRegistryInstalled,
} from '../lib/cowork-work-entries';
import {
  DAEMON_WORKTREE_SETTINGS_PLATFORMS,
  isDefiniteRefusal,
  routeWorkEntryReorder,
  workEntryLifecycleRoute,
} from '../lib/daemon-worktree-settings-route';
import {
  captureLocalBotEffectAdmission,
  resolveBotEffectTarget,
  runResolvedBotEffect,
} from '../bots/bot-effect-admission';
import { DiscoveryError } from '../project-discovery/errors';
import { publishSidebarItemGroupsChangedElsewhere } from '../lib/sidebar-item-groups';
import { onDaemonShared } from './electron-daemon-worktree-access';
import { isRemoteBridgeSender } from '../remote-control/host/bridge-window';

function unsupportedWorkEntryChange(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message: 'Work Entry changes require an updated background service.',
    retry: { kind: 'never' },
  });
}

function requireLifecycleRevision(revision: number | undefined): void {
  if ((revision ?? 0) < 2) throw unsupportedWorkEntryChange();
}

export async function createWorkEntryOnDaemon(
  workspaceId: string,
  request: CoworkWorkEntryCreateRequest,
): Promise<CoworkWorkEntryCreateResponse> {
  const route = workEntryLifecycleRoute();
  const target = resolveBotEffectTarget({ projectId: workspaceId });
  if (target.kind === 'unresolved')
    throw new DiscoveryError('not_found', 'Task was not found.');
  const admission =
    target.kind === 'bot'
      ? captureLocalBotEffectAdmission(target.botId)
      : undefined;
  const reuseInspection =
    request.title || request.skipEmptyEntryReuse === true
      ? undefined
      : await inspectWorkEntryReuse(workspaceId, request.sidebarItemGroupId);
  const answer = await route.sendStrict(
    { operation: 'core.workEntry.create', workspaceId },
    (client) => {
      requireLifecycleRevision(
        client.manifest.schemaRevisions?.get('core.workEntry.create'),
      );
      return (session, call): Promise<unknown> =>
        runResolvedBotEffect(target, admission, () =>
          session.instruction(
            'core.workEntry.create',
            {
              workspaceId,
              ...(request.title !== undefined && { title: request.title }),
              ...(request.sidebarItemGroupId !== undefined && {
                sidebarItemGroupId: request.sidebarItemGroupId,
              }),
              ...(reuseInspection && { reuseInspection }),
            },
            call,
          ),
        );
    },
    randomUUID(),
  );
  const result = CoreWorkEntryCreateResultSchema.parse(answer.result);
  await runResolvedBotEffect(target, admission, () => {
    publishSidebarItemGroupsChangedElsewhere(workspaceId);
    notifyWorkEntryListChanged(workspaceId);
  });
  return {
    entry: await projectCreatedWorkEntry(workspaceId, result),
    reusedExistingEmpty: result.reusedExistingEmpty,
  };
}

/** Check support before retiring views or wiping chats. Send at the row
 * commit, inside the existing archive lock and cleanup holds. */
export async function prepareWorkEntryRemovalOnDaemon(
  workspaceId: string,
  entryId: string,
  lockAfterArchive: boolean,
): Promise<(createdAt: string) => Promise<void>> {
  const route = workEntryLifecycleRoute();
  const save = { operation: 'core.workEntry.delete', workspaceId } as const;
  let admitted = false;
  await route.send(save, (client) => {
    requireLifecycleRevision(
      client.manifest.schemaRevisions?.get(save.operation),
    );
    admitted = true;
    return null;
  });
  if (!admitted) requireLifecycleRevision(undefined);
  return async (expectedCreatedAt) => {
    let sent = false;
    try {
      const answer = await route.sendStrict(
        save,
        (client) => {
          requireLifecycleRevision(
            client.manifest.schemaRevisions?.get(save.operation),
          );
          return (session, call): Promise<unknown> => {
            sent = true;
            return session.instruction(
              'core.workEntry.delete',
              {
                workspaceId,
                entryId,
                expectedCreatedAt,
                lockAfterArchive,
              },
              call,
            );
          };
        },
        randomUUID(),
      );
      CoreWorkEntryDeleteResultSchema.parse(answer.result);
    } catch (error) {
      // If the answer was lost after installation, settle the queue and
      // browser retirement as committed. A missing registry proves nothing.
      if (
        !sent ||
        (error instanceof CanopyOperationError &&
          isDefiniteRefusal(error.payload)) ||
        !(await probeWorkEntryRegistryInstalled(workspaceId)) ||
        (await readWorkEntryRegistryRowState(workspaceId, entryId)) !== 'absent'
      )
        throw error;
    }
    forgetRemovedWorkEntry(workspaceId, entryId);
    publishSidebarItemGroupsChangedElsewhere(workspaceId);
  };
}

/** A lost answer's resends, the nth after n * `ms` (past 30 s). */
export const WORK_ENTRY_REORDER_SETTLE = { attempts: 10, ms: 600 };

// One reorder of a workspace on the wire at a time, in the window's order.
const inFlight = new Map<string, Promise<unknown>>();

// A local window's reorder on core-daemon (CAN-9912 L6 W5); `null`: stays
// in process. Once sent, a reorder never runs in process.
export async function reorderWorkEntriesOnDaemon(
  workspaceId: string,
  entryIds: readonly string[],
): Promise<CoreWorkEntryReorderResult | null> {
  let sent = false;
  let refused = false; // refused before deciding: never resent
  let decided = false; // any final daemon answer: resent no more
  let expectedRevision = '';
  const key = randomUUID();
  const signal = (): void => {
    publishSidebarItemGroupsChangedElsewhere(workspaceId);
    notifyWorkEntryListChanged(workspaceId);
  };
  const sendOnce = async (): Promise<CoreWorkEntryReorderResult | null> => {
    const answer = await routeWorkEntryReorder(
      workspaceId,
      (client, call) => {
        sent = true;
        return client
          .instruction(
            'core.workEntry.reorder',
            { workspaceId, entryIds: [...entryIds], expectedRevision },
            call,
          )
          .catch((error: unknown) => {
            const typed =
              error instanceof CanopyClientError ||
              error instanceof CanopyOperationError;
            refused = typed && isDefiniteRefusal(error.payload);
            decided =
              refused ||
              (typed &&
                isCanopyAnswer(error) &&
                error.payload.retry.kind !== 'same_idempotency_key');
            throw error;
          });
      },
      key,
    );
    const result =
      answer && CoreWorkEntryReorderResultSchema.parse(answer.result);
    if (result?.written) signal(); // only once the daemon wrote
    return result;
  };
  // A lost answer may still commit. Its key's replay answers the resend with
  // `requestInProgress`, then the first outcome; a restarted daemon has no
  // first to wait for. Then, on a final answer, or out of resends, refresh.
  const settle = async (): Promise<void> => {
    const { attempts, ms } = WORK_ENTRY_REORDER_SETTLE;
    for (let n = 1; !decided && n <= attempts; n += 1) {
      await new Promise((resolve) => setTimeout(resolve, ms * n));
      decided = false;
      if (await sendOnce().catch(() => false)) return;
    }
    signal();
  };
  const send = (inFlight.get(workspaceId) ?? Promise.resolve())
    .catch(() => undefined)
    .then(async () => {
      expectedRevision = await readWorkEntryRegistryRevision(workspaceId);
      return sendOnce();
    });
  const settled = send.catch(() => (sent && !refused ? settle() : undefined));
  inFlight.set(workspaceId, settled);
  void settled.finally(() => {
    if (inFlight.get(workspaceId) === settled) inFlight.delete(workspaceId);
  });
  return send;
}

/** How long a list waits on core-daemon before main reads the file itself. */
export const WORK_ENTRY_LIST_DEADLINE = { ms: 2_000 };

/**
 * A local window's registry rows and revision from core-daemon (CAN-9912 L6
 * W5), or `null` to read in process. A daemon that is unreachable, doesn't
 * offer the read, refuses it or misses the deadline leaves main's own read of
 * the same file; this read writes nothing.
 */
export async function listWorkEntryRowsOnDaemon(
  workspaceId: string,
): Promise<CoreWorkEntryListResult | null> {
  try {
    if (
      DAEMON_WORKTREE_SETTINGS_PLATFORMS[hostPlatformOperatingSystem()] !== true
    )
      return null;
    const { ms } = WORK_ENTRY_LIST_DEADLINE;
    // The same budget bounds main's wait and the daemon's dispatch.
    const deadlineAt = new Date(Date.now() + ms).toISOString();
    const deadline = AbortSignal.timeout(ms);
    const expired = new Promise<null>((resolve) => {
      deadline.addEventListener('abort', () => resolve(null), { once: true });
    });
    const read = onDaemonShared('core.workEntry.list', (session) =>
      session.query(
        'core.workEntry.list',
        { workspaceId },
        { signal: deadline, metadata: { deadlineAt } },
      ),
    ).catch(() => null); // main still holds the same registry
    const answer = await Promise.race([read, expired]);
    return answer && CoreWorkEntryListResultSchema.parse(answer);
  } catch {
    return null;
  }
}

/** Poll past the update deadline and the 30 s registry lock wait after a lost reply. */
export const WORK_ENTRY_UPDATE_SETTLE = {
  deadlineMs: 10_000,
  pollsMs: [1_000, 2_000, 5_000, 10_000, 20_000, 30_000, 45_000],
};

/** A local edit is sent once. A lost reply can still mean the edit landed. */
export async function updateWorkEntryOnDaemon(
  params: CoreWorkEntryUpdateParams,
): Promise<void> {
  const { workspaceId } = params;
  const signal = (): void => {
    publishSidebarItemGroupsChangedElsewhere(workspaceId);
    notifyWorkEntryListChanged(workspaceId);
    // The renderer reloads the workspace's rows on this event; it skipped
    // its own reload when the IPC call rejected. Local windows only.
    for (const window of BrowserWindow.getAllWindows())
      try {
        if (!window.isDestroyed() && !isRemoteBridgeSender(window.webContents))
          window.webContents.send(IPC_CHANNELS.standaloneChatMetaUpdated, {
            projectId: workspaceId,
          });
      } catch {
        // A renderer going away misses one refresh; the others still get it.
      }
  };
  let sent = false;
  try {
    const answer = await workEntryLifecycleRoute().send(
      { operation: 'core.workEntry.update', workspaceId },
      (client) => {
        // A pin-only daemon refuses a title or status as `never`; ask for
        // revision 2 first so an older daemon reports missing support.
        if (params.title !== undefined || params.status !== undefined)
          requireLifecycleRevision(
            client.manifest.schemaRevisions?.get('core.workEntry.update'),
          );
        return (session, call): Promise<unknown> => {
          sent = true;
          const { deadlineMs } = WORK_ENTRY_UPDATE_SETTLE;
          return session.instruction('core.workEntry.update', params, {
            ...call,
            metadata: {
              ...call.metadata,
              deadlineAt: new Date(Date.now() + deadlineMs).toISOString(),
            },
          });
        };
      },
      randomUUID(),
    );
    // Keep the settings route's pre-send outage and lost-reply semantics,
    // but never rerun an unadvertised edit in Electron.
    if (!answer) throw unsupportedWorkEntryChange();
    const result = CoreWorkEntryUpdateResultSchema.parse(answer.result);
    if (result.updated) publishSidebarItemGroupsChangedElsewhere(workspaceId);
  } catch (error) {
    const refused =
      error instanceof CanopyOperationError && isDefiniteRefusal(error.payload);
    if (sent && !refused) {
      signal();
      void (async (): Promise<void> => {
        // The rows, not the revision: a rename can leave the order unchanged.
        const read = (): Promise<string | null> =>
          readWorkEntriesFileStrict(workspaceId).then(
            (file) => JSON.stringify(file.entries),
            () => null,
          );
        let seen = await read();
        let waited = 0;
        for (const mark of WORK_ENTRY_UPDATE_SETTLE.pollsMs) {
          await new Promise((resolve) => setTimeout(resolve, mark - waited));
          waited = mark;
          const now = await read();
          if (now !== seen) signal();
          seen = now;
        }
        signal();
      })();
    }
    throw error;
  }
}
