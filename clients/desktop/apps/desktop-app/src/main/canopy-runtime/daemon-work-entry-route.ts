import { randomUUID } from 'node:crypto';
import { BrowserWindow } from 'electron';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { CanopyClientError } from '@canopy/core-client';
import { isCanopyAnswer } from '@canopy/core-client/outcome';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  CoreWorkEntryListResultSchema,
  CoreWorkEntryReorderResultSchema,
  CoreWorkEntryUpdateResultSchema,
  type CoreWorkEntryListResult,
  type CoreWorkEntryReorderResult,
  type CoreWorkEntryUpdateResult,
} from '@canopy/protocol/canopy-core';
import {
  notifyWorkEntryListChanged,
  readWorkEntriesFileStrict,
  readWorkEntryRegistryRevision,
} from '../lib/cowork-work-entries';
import {
  DAEMON_WORKTREE_SETTINGS_PLATFORMS,
  isDefiniteRefusal,
  routeWorkEntryReorder,
} from '../lib/daemon-worktree-settings-route';
import { publishSidebarItemGroupsChangedElsewhere } from '../lib/sidebar-item-groups';
import { onDaemonShared } from './electron-daemon-worktree-access';
import { isRemoteBridgeSender } from '../remote-control/host/bridge-window';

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

/**
 * A pin's bounds: the daemon starts it only before `deadlineMs`, then waits
 * at most 30 s for the registry lock. After a lost answer main never resends
 * (a daemon that lost the key would pin again); it reads the registry
 * rows at each `pollsMs` mark, past both bounds, and refreshes the
 * windows on each change and once at the end.
 */
export const WORK_ENTRY_PIN_SETTLE = {
  deadlineMs: 10_000,
  pollsMs: [1_000, 2_000, 5_000, 10_000, 20_000, 30_000, 45_000],
};

/**
 * A local window's pin on core-daemon (CAN-9912 L6 W5); `null`: in process.
 * Once sent it never runs in process and is never resent: a lost answer is
 * reported as one that may have saved, and the windows refresh as the
 * registry settles.
 */
export async function updateWorkEntryPinOnDaemon(
  workspaceId: string,
  entryId: string,
  pinned: boolean,
): Promise<CoreWorkEntryUpdateResult | null> {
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
    const answer = await routeWorkEntryReorder(
      workspaceId,
      (client, call) => {
        sent = true;
        const { deadlineMs } = WORK_ENTRY_PIN_SETTLE;
        return client.instruction(
          'core.workEntry.update',
          { workspaceId, entryId, pinned },
          {
            ...call,
            metadata: {
              ...call.metadata,
              deadlineAt: new Date(Date.now() + deadlineMs).toISOString(),
            },
          },
        );
      },
      randomUUID(),
      'core.workEntry.update',
    );
    const result =
      answer && CoreWorkEntryUpdateResultSchema.parse(answer.result);
    if (result?.updated) publishSidebarItemGroupsChangedElsewhere(workspaceId);
    return result;
  } catch (error) {
    const refused =
      error instanceof CanopyOperationError && isDefiniteRefusal(error.payload);
    if (sent && !refused) {
      signal();
      void (async (): Promise<void> => {
        // The rows, not the revision: a pin outside a group keeps the order.
        const read = (): Promise<string | null> =>
          readWorkEntriesFileStrict(workspaceId).then(
            (file) => JSON.stringify(file.entries),
            () => null,
          );
        let seen = await read();
        let waited = 0;
        for (const mark of WORK_ENTRY_PIN_SETTLE.pollsMs) {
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
