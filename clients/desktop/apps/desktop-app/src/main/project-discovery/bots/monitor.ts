import type { AgentActionErrorCode } from '@canopy/agent-actions';
import { botMonitorActionSchema } from '@canopy/agent-actions/families/bots/actions';
import { firstIssueMessage } from '@canopy/agent-actions/families/projects/actions';
import type { ProjectTask } from '@canopy/desktop-shared/lib/project-tasks';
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
import { listDiscoverableTasks } from '../chats-list';
import { DiscoveryError } from '../errors';
import type { ProjectDiscoveryCaller } from '../index';
import { requireAuthorizedProject } from '../owner-policy';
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
  const task = (
    await listDiscoverableTasks(project.projectId, project.type)
  ).find(({ id }) => id === taskId);
  return task
    ? { projectId: project.projectId, title: monitoredTaskTitle(task) }
    : null;
}

function monitoredTaskTitle(task: ProjectTask): string {
  return task.runsIn === 'worktree'
    ? monitoredWorktreeLabel(task.record)
    : (task.record.title ?? task.record.summary?.title ?? task.id);
}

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
