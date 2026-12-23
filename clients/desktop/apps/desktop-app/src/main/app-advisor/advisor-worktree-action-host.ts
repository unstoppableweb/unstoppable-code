import type { BrowserWindow } from 'electron';
import { IPC_CHANNELS, type WorktreeData } from '@canopy/desktop-shared/types';
import { creatingBot } from '../lib/creating-bot';
import { windowAgentInterfacePort } from '../agent-host-adapters/window-agent-interface-port';
import { startCreationMonitorInDaemon } from '../lib/daemon-bots-route';
import { createAgentChatWorktree } from '../lib/agent-chat-worktree';
import {
  launchCiCheckFixChat,
  launchMergeConflictResolutionChat,
  launchPrCommentTriageChat,
} from '../lib/builtin-gh-chat';
import { assertWritableScope } from '../lib/read-only-scope';
import {
  readAllSidebarItems,
  resolveWorktreeEffectiveFor,
} from '../lib/sidebar-items';
import { sendToAllWindows } from '../lib/window-send';
import { readWorkspaceWorktrees } from '../lib/workspace-persistence';
import { updateWorktree } from '../lib/worktree-update';
import { readPreferencesFile } from '../lib/preferences-store';
import {
  getDaemonHooksConfigRoute,
  unwrapHookConfigError,
} from '../canopy-runtime/daemon-hooks-config-route';
import { RemoteControlServiceError } from '../services/remote-control-service-error';
import { isSplitLocked } from '../services/split-lock-service';
import { getWorktreeDiffStatsOnly } from '../lib/worktree-service';
import type { AdvisorWorktreeActionHost } from './advisor-worktree-actions';

/**
 * The main owners behind App Advisor's moved worktree actions (CAN-5997).
 * Writes go through the keyed W5 boundaries as App Advisor; the updated row
 * is announced to every window, as main's other worktree writes are.
 */
export function mainAdvisorWorktreeActionHost(options: {
  getMainWindow: () => BrowserWindow | null;
  selectWorktree: AdvisorWorktreeActionHost['selectWorktree'];
  /**
   * CAN-8697: the calling chat's project, from its trusted destination, never
   * from the action. When it is a custom Bot's, a worktree created here
   * records that Bot as `createdBy` and gets the Bot's default monitor
   * (BOTS-21). The Orchestrator's worktrees record none, as before.
   */
  chatProjectId?: string;
  /**
   * CAN-10546: whether a fix chat started now becomes its worktree's active
   * tab; false for a Bot turn the person didn't start. Absent: true.
   */
  activateFixChatTab?: () => boolean;
  /** A fresh Git status read of the worktree; rejects when it fails. */
  /** The project's stored worktree rows. */
  readWorktrees?: (workspaceId: string) => Promise<WorktreeData[]>;
  readSourceStatus?: (
    projectId: string,
    worktreeId: string,
  ) => Promise<unknown>;
}): AdvisorWorktreeActionHost {
  const readSourceStatus = options.readSourceStatus ?? getWorktreeDiffStatsOnly;
  const readWorktrees = options.readWorktrees ?? readWorkspaceWorktrees;
  // The keyed writers return a portable projection, not the full row the
  // renderer keeps, so windows are told to reload the project's worktrees.
  const announce = (workspaceId: string): void => {
    sendToAllWindows(IPC_CHANNELS.workspaceWorktreesUpdated, { workspaceId });
  };
  return {
    readItems: async () => (await readAllSidebarItems()).items,
    readWorktreeEffective: async (projectId, worktreeId) =>
      (
        await resolveWorktreeEffectiveFor(projectId, 'worktree.effective', [
          worktreeId,
        ])
      )[worktreeId],
    updateWorktree: async (request) => {
      const { worktree } = await updateWorktree(request);
      announce(request.workspaceId);
      return worktree;
    },
    setPausedHookKeys: async (request) => {
      try {
        await getDaemonHooksConfigRoute().setPaused({
          workspaceId: request.projectId,
          worktreeId: request.worktreeId,
          pausedHookKeys: [...request.pausedHookKeys],
          _meta: { idempotencyKey: request.idempotencyKey },
        });
      } catch (error) {
        unwrapHookConfigError(error, { mapNotFoundToRemoteControl: true });
      }
      announce(request.projectId);
      const worktree = (await readWorktrees(request.projectId)).find(
        (row) => row.uuid === request.worktreeId,
      );
      if (!worktree) {
        throw new RemoteControlServiceError(
          'not_found',
          `Worktree ${request.worktreeId} not found in project ${request.projectId}`,
        );
      }
      return worktree;
    },
    verifySourceStatus: async (projectId, worktreeId) => {
      // A fresh read, never the cached entry a failed refresh falls back to.
      try {
        await readSourceStatus(projectId, worktreeId);
        return true;
      } catch {
        return false;
      }
    },
    hasMainWindow: () => {
      const window = options.getMainWindow();
      return window !== null && !window.isDestroyed();
    },
    createWorktree: async (request) => {
      const creator = creatingBot(options.chatProjectId);
      const { title, ...createRequest } = request;
      const created = await createAgentChatWorktree({
        ...createRequest,
        callerSource: 'app-advisor',
        // CAN-10290 S2a: a Bot's own create waits at its limit, not refused.
        ...(creator ? { createdBy: creator, botHoldable: true as const } : {}),
        interfacePort: windowAgentInterfacePort(options.getMainWindow),
        getWindow: options.getMainWindow,
      });
      if (created.status !== 'created') return created;
      // Windows reload worktrees on a debounce; send the full list, which
      // they apply at once, so a following select finds the new row.
      sendToAllWindows(IPC_CHANNELS.workspaceWorktreesUpdated, {
        workspaceId: request.workspaceId,
        worktrees: await readWorktrees(request.workspaceId),
      });
      if (!creator) return created;
      // BOTS-21: the worktree is committed, so monitoring never fails the
      // creation. A keyed replay finds the monitor already running.
      const monitoring = await startCreationMonitorInDaemon(creator, {
        projectId: request.workspaceId,
        taskId: created.worktreeId,
        title: title ?? null,
      });
      return { ...created, monitoring };
    },
    isSplitLocked,
    launchFixChat: async (type, request) => {
      assertWritableScope(request.projectId);
      // CAN-10290 R11: a Bot's held task starts only through its held brief.
      if (creatingBot(options.chatProjectId)) {
        const { BOT_HELD_TASK_FIX_CHAT_MESSAGE, isHeldBotTask } =
          await import('../bots/bot-work-limit');
        if (await isHeldBotTask(request.projectId, request.worktreeId))
          throw new Error(BOT_HELD_TASK_FIX_CHAT_MESSAGE);
      }
      const startFixChat =
        type === 'worktree.start_ci_check_fix'
          ? launchCiCheckFixChat
          : type === 'worktree.start_merge_conflict_resolution'
            ? launchMergeConflictResolutionChat
            : launchPrCommentTriageChat;
      return startFixChat({
        projectId: request.projectId,
        worktreeId: request.worktreeId,
        ...(request.repoId ? { selectedRepoId: request.repoId } : {}),
        prefs: await readPreferencesFile(),
        context: {
          repoName: request.repoName,
          branchName: request.branchName,
        },
        getWindow: options.getMainWindow,
        turnSource: 'agent',
        activateTab: options.activateFixChatTab?.() ?? true,
      });
    },
    selectWorktree: options.selectWorktree,
  };
}
