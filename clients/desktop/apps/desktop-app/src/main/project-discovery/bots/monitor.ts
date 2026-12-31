import type { AgentActionErrorCode } from '@canopy/agent-actions';
import { botMonitorActionSchema } from '@canopy/agent-actions/families/bots/actions';
import { firstIssueMessage } from '@canopy/agent-actions/families/projects/actions';
import type { AppAdvisorActionResponse } from '@canopy/desktop-shared/types';
import {
  APP_ADVISOR_BOT_ID,
  botIdForProjectId,
  isBotProjectId,
} from '@canopy/protocol/chat-targets';
import { BotMonitorError } from '@canopy/core-runtime/node/bots/monitor-store';
import {
  BOT_MONITOR_LIMIT,
  BOT_MONITOR_LIMIT_MESSAGE,
} from '@canopy/core-runtime/node/bots/monitors';
import { isBotsExperimentEnabled } from '../../bots/gate';
import {
  listBotMonitorsForBotInDaemon,
  startBotMonitorInDaemon,
  stopBotMonitorActionInDaemon,
} from '../../lib/daemon-bots-route';
import { isDiscoverableWorkEntry, isDiscoverableWorktree } from '../chats-list';
import { DiscoveryError } from '../errors';
import type { ProjectDiscoveryCaller } from '../index';
import { requireAuthorizedProject } from '../owner-policy';
import { readProjectEntries, readProjectWorktrees } from '../sources';
import { monitoredWorktreeLabel } from './monitor-titles';

type Response = Omit<AppAdvisorActionResponse, 'requestId'>;

function failure(code: AgentActionErrorCode, message: string): Response {
  return { ok: false, error: { code, message } };
}

const MONITOR_ERRORS: Record<
  BotMonitorError['reason'],
  { code: AgentActionErrorCode; message: string }
> = {
  experiment_off: {
    code: 'unsupported_action',
    message: 'Bots are unavailable.',
  },
  limit_reached: { code: 'quota_exceeded', message: BOT_MONITOR_LIMIT_MESSAGE },
  no_primary: {
    code: 'unsupported_action',
    message: 'Monitoring needs a Bot with a Primary chat.',
  },
  storage_failed: {
    code: 'execution_failed',
    message: 'Bot monitors could not be saved.',
  },
};

/** The task's title, when the caller can discover the task; null when not. */
async function discoverableTaskTitle(
  projectId: string,
  taskId: string,
  caller: ProjectDiscoveryCaller,
): Promise<{ projectId: string; title: string } | null> {
  const project = await requireAuthorizedProject(projectId, caller);
  if (project.readiness === 'unavailable')
    throw new DiscoveryError(
      'execution_failed',
      'Project inventory could not be read.',
    );
  if (project.type === 'cowork') {
    const entry = (await readProjectEntries(project.projectId)).entries.find(
      (candidate) =>
        candidate.id === taskId && isDiscoverableWorkEntry(candidate),
    );
    return entry
      ? {
          projectId: project.projectId,
          title: entry.title ?? entry.summary?.title ?? entry.id,
        }
      : null;
  }
  const worktree = (await readProjectWorktrees(project.projectId)).find(
    (candidate) =>
      candidate.uuid === taskId && isDiscoverableWorktree(candidate),
  );
  return worktree
    ? {
        projectId: project.projectId,
        title: monitoredWorktreeLabel(worktree),
      }
    : null;
}

/**
 * bots.monitor.* for a Bot's own chats (BOTS-21). The calling Bot comes from
 * the trusted chat address, never from the payload; project agents, the
 * default Bot and pipelines are refused.
 */
export async function dispatchBotMonitorAction(
  action: unknown,
  caller: ProjectDiscoveryCaller,
  context: { chat: { projectId: string } },
): Promise<Response> {
  const botId =
    caller.kind === 'app_advisor'
      ? botIdForProjectId(context.chat.projectId)
      : null;
  if (botId === null || botId === APP_ADVISOR_BOT_ID)
    return failure(
      'unsupported_action',
      'Monitoring is available only to a Bot with a Primary chat.',
    );
  if (!isBotsExperimentEnabled())
    return failure('unsupported_action', 'Bots are unavailable.');
  const parsed = botMonitorActionSchema.safeParse(action);
  if (!parsed.success)
    return failure(
      'invalid_payload',
      firstIssueMessage(parsed.error, 'Invalid monitor action'),
    );
  try {
    const request = parsed.data;
    if (request.type === 'bots.monitor.list') {
      const monitors = await listBotMonitorsForBotInDaemon(botId);
      return {
        ok: true,
        result: {
          monitors: monitors.map((record) => ({
            projectId: record.projectId,
            taskId: record.taskId,
            title: record.title,
            startedBy: record.startedBy,
            startedAt: record.startedAt,
          })),
          limit: BOT_MONITOR_LIMIT,
        },
      };
    }
    if (request.type === 'bots.monitor.stop')
      return {
        ok: true,
        result: await stopBotMonitorActionInDaemon({
          botId,
          projectId: request.projectId,
          taskId: request.taskId,
        }),
      };
    // A Bot monitors project tasks, never another Bot's.
    if (isBotProjectId(request.projectId))
      return failure('not_found', 'Task was not found.');
    const task = await discoverableTaskTitle(
      request.projectId,
      request.taskId,
      caller,
    );
    if (task === null) return failure('not_found', 'Task was not found.');
    return {
      ok: true,
      result: await startBotMonitorInDaemon({
        botId,
        projectId: task.projectId,
        taskId: request.taskId,
        title: task.title,
        startedBy: 'bot',
      }),
    };
  } catch (error) {
    if (error instanceof DiscoveryError)
      return failure(error.code, error.message);
    if (error instanceof BotMonitorError) {
      const mapped = MONITOR_ERRORS[error.reason];
      return failure(mapped.code, mapped.message);
    }
    return failure('execution_failed', 'Bot monitors could not be read.');
  }
}
