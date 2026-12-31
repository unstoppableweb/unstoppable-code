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
import { DaemonWriteLeaseRefusal } from './daemon-write-lease';
import { isRemoteBridgeSender } from '../remote-control/host/bridge-window';

function workEntryWriteRefused(error: unknown): boolean {
  return (
    error instanceof DaemonWriteLeaseRefusal ||
    (error instanceof CanopyOperationError && isDefiniteRefusal(error.payload))
  );
}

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
      if (
        !sent ||
        workEntryWriteRefused(error) ||
        !(await probeWorkEntryRegistryInstalled(workspaceId)) ||
        (await readWorkEntryRegistryRowState(workspaceId, entryId)) !== 'absent'
      )
        throw error;
    }
    forgetRemovedWorkEntry(workspaceId, entryId);
    publishSidebarItemGroupsChangedElsewhere(workspaceId);
  };
}

export const WORK_ENTRY_REORDER_SETTLE = { attempts: 10, ms: 600 };

const inFlight = new Map<string, Promise<unknown>>();

export async function reorderWorkEntriesOnDaemon(
  workspaceId: string,
  entryIds: readonly string[],
): Promise<CoreWorkEntryReorderResult | null> {
  let sent = false;
  let refused = false;
  let decided = false;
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
    if (result?.written) signal();
    return result;
  };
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

export const WORK_ENTRY_LIST_DEADLINE = { ms: 2_000 };

export async function listWorkEntryRowsOnDaemon(
  workspaceId: string,
): Promise<CoreWorkEntryListResult | null> {
  try {
    if (
      DAEMON_WORKTREE_SETTINGS_PLATFORMS[hostPlatformOperatingSystem()] !== true
    )
      return null;
    const { ms } = WORK_ENTRY_LIST_DEADLINE;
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
    ).catch(() => null);
    const answer = await Promise.race([read, expired]);
    return answer && CoreWorkEntryListResultSchema.parse(answer);
  } catch {
    return null;
  }
}

export const WORK_ENTRY_UPDATE_SETTLE = {
  deadlineMs: 10_000,
  pollsMs: [1_000, 2_000, 5_000, 10_000, 20_000, 30_000, 45_000],
};

export async function updateWorkEntryOnDaemon(
  params: CoreWorkEntryUpdateParams,
): Promise<void> {
  const { workspaceId } = params;
  const signal = (): void => {
    publishSidebarItemGroupsChangedElsewhere(workspaceId);
    notifyWorkEntryListChanged(workspaceId);
    for (const window of BrowserWindow.getAllWindows())
      try {
        if (!window.isDestroyed() && !isRemoteBridgeSender(window.webContents))
          window.webContents.send(IPC_CHANNELS.standaloneChatMetaUpdated, {
            projectId: workspaceId,
          });
      } catch {}
  };
  let sent = false;
  try {
    const answer = await workEntryLifecycleRoute().send(
      { operation: 'core.workEntry.update', workspaceId },
      (client) => {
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
    if (!answer) throw unsupportedWorkEntryChange();
    const result = CoreWorkEntryUpdateResultSchema.parse(answer.result);
    if (result.updated) publishSidebarItemGroupsChangedElsewhere(workspaceId);
  } catch (error) {
    if (sent && !workEntryWriteRefused(error)) {
      signal();
      void (async (): Promise<void> => {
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
