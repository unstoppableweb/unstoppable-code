import type { BrowserWindow } from 'electron';
import {
  emptyMoveToGroupOutputs,
  PipelineHostRefusal,
  type MoveToGroupInputs,
  type MoveToGroupNotGroupedReason,
} from '@canopy/execution-engine/pipelines/host-actions';
import type { SidebarItemGroupScope } from '@canopy/protocol/sidebar';
import { emptyCreateWorktreeOutputs } from '@canopy/execution-engine/pipelines/host-create-worktree';
import {
  emptyCreateBotEntryOutputs,
  emptyCreateProjectEntryOutputs,
} from '@canopy/execution-engine/pipelines/host-create-entry';
import { emptySendAgentMessageOutputs } from '@canopy/execution-engine/pipelines/host-send-agent-message';
import { emptyWaitForAgentReplyOutputs } from '@canopy/execution-engine/pipelines/host-wait-for-agent-reply';
import { emptyPublishReviewOutputs } from '@canopy/execution-engine/pipelines/host-publish-review';
import { emptyBrowserActionsOutputs } from '@canopy/execution-engine/pipelines/host-browser-actions';
import type {
  PipelineHostActionCaller,
  PipelineHostActionControls,
  PipelineHostActionRequest,
  PipelineHostActionResult,
  PipelineHostActions,
  PipelineHostRunResult,
} from '@canopy/execution-engine/node/pipelines/executor/types';
import { logMainProcessError } from '../lib/main-process-logging';
import {
  sidebarItemGroupsService,
  SidebarItemGroupRefusalError,
} from '../services/sidebar-item-groups-service';
import { randomUUID } from 'node:crypto';
import { getActiveDesktopRuntime } from '../canopy-runtime/desktop-runtime';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import { preserveRuntimeCauseError } from '../canopy-runtime/runtime-cause-error';
import {
  BOT_GROUPS_UNAVAILABLE_MESSAGE,
  resolveTask,
  type PipelineHostOwnerCheck,
} from './host-task-resolution';
import { runCreateWorktreeHostAction } from './host-create-worktree';
import {
  runCreateBotEntryHostAction,
  runCreateProjectEntryHostAction,
} from './host-create-entry';
import { runSendAgentMessageHostAction } from './host-send-agent-message';

function notGrouped(
  reason: MoveToGroupNotGroupedReason,
): Record<string, string> {
  return {
    group_id: '',
    group_name: '',
    group_created: 'false',
    grouped: 'false',
    not_grouped_reason: reason,
  };
}

function grouped(
  groupId: string,
  groupName: string,
  created: boolean,
): Record<string, string> {
  return {
    group_id: groupId,
    group_name: groupName,
    group_created: String(created),
    grouped: 'true',
    not_grouped_reason: '',
  };
}

async function moveItemThroughRuntime(
  scope: SidebarItemGroupScope,
  itemId: string,
  groupId: string | null,
): Promise<void> {
  await preserveRuntimeCauseError(
    getActiveDesktopRuntime().instruction(
      'core.sidebar.group.item.move',
      {
        scope:
          scope.appAdvisor === true
            ? { appAdvisor: true }
            : { workspaceId: scope.workspaceLocalId },
        itemId,
        groupId,
      },
      {
        caller: {
          principalId: 'local-desktop-user',
          clientInstanceId: 'desktop-main-pipeline-move-to-group',
          authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
          interfaceKind: 'desktop',
          grants: ['core.sidebar.write'],
        },
        metadata: { idempotencyKey: randomUUID() },
      },
    ),
  );
}

async function applyGroupTarget(
  scope: SidebarItemGroupScope,
  taskId: string,
  target: MoveToGroupInputs['target'],
): Promise<Record<string, string>> {
  try {
    switch (target.kind) {
      case 'remove':
        await moveItemThroughRuntime(scope, taskId, null);
        return notGrouped('removed');
      case 'id': {
        await moveItemThroughRuntime(scope, taskId, target.groupId);
        const groups = await sidebarItemGroupsService.list(scope);
        const group = groups.find(
          (candidate) => candidate.id === target.groupId,
        );
        return grouped(target.groupId, group?.name ?? '', false);
      }
      case 'name': {
        const { group, created } =
          await sidebarItemGroupsService.assignItemToNamedGroup({
            scope,
            itemId: taskId,
            name: target.name,
            ...(target.color ? { color: target.color } : {}),
          });
        return grouped(group.id, group.name, created);
      }
    }
  } catch (error) {
    if (error instanceof SidebarItemGroupRefusalError) {
      return notGrouped(error.code);
    }
    throw error;
  }
}

async function runMoveToGroup(
  inputs: MoveToGroupInputs,
  caller: PipelineHostActionCaller,
  assertTargetOwner: PipelineHostOwnerCheck,
  signal: AbortSignal,
): Promise<PipelineHostActionResult> {
  const { target, scope } = await resolveTask(inputs.task, caller);
  await assertTargetOwner(caller, target);
  if (scope === null)
    throw new PipelineHostRefusal(
      'unsupported_action',
      BOT_GROUPS_UNAVAILABLE_MESSAGE,
    );
  signal.throwIfAborted();
  const outputs = await applyGroupTarget(
    scope,
    inputs.task.taskId,
    inputs.target,
  );
  return { status: 'success', outputs };
}

function emptyOutputsFor(
  action: PipelineHostActionRequest['action'],
): Record<string, string> {
  switch (action) {
    case 'move-to-group':
      return emptyMoveToGroupOutputs();
    case 'create-worktree':
      return emptyCreateWorktreeOutputs();
    case 'create-project-entry':
      return emptyCreateProjectEntryOutputs();
    case 'create-bot-entry':
      return emptyCreateBotEntryOutputs();
    case 'send-agent-message':
      return emptySendAgentMessageOutputs();
    case 'wait-for-agent-reply':
      return emptyWaitForAgentReplyOutputs();
    case 'github-publish-review':
      return emptyPublishReviewOutputs();
    case 'browser-actions':
      return emptyBrowserActionsOutputs();
  }
}

export function createDesktopPipelineHostActions(deps: {
  assertTargetOwner: PipelineHostOwnerCheck;
  getWindow?: () => BrowserWindow | null;
}): PipelineHostActions {
  const { assertTargetOwner } = deps;
  const getWindow = deps.getWindow ?? ((): BrowserWindow | null => null);
  return {
    async run(
      request: PipelineHostActionRequest,
      caller: PipelineHostActionCaller,
      signal: AbortSignal,
      controls?: PipelineHostActionControls,
    ): Promise<PipelineHostRunResult> {
      try {
        switch (request.action) {
          case 'move-to-group':
            return await runMoveToGroup(
              request.inputs,
              caller,
              assertTargetOwner,
              signal,
            );
          case 'create-worktree':
            return await runCreateWorktreeHostAction(
              request.inputs,
              caller,
              { assertTargetOwner, getWindow },
              signal,
              controls,
            );
          case 'create-project-entry':
            return await runCreateProjectEntryHostAction(
              request.inputs,
              caller,
              { assertTargetOwner },
              signal,
              controls,
            );
          case 'create-bot-entry':
            return await runCreateBotEntryHostAction(
              request.inputs,
              caller,
              { assertTargetOwner },
              signal,
              controls,
            );
          case 'send-agent-message':
            return await runSendAgentMessageHostAction(
              request.inputs,
              caller,
              { assertTargetOwner },
              signal,
              controls,
            );
          case 'wait-for-agent-reply': {
            const { runWaitForAgentReplyHostAction } =
              await import('./host-wait-for-agent-reply');
            return await runWaitForAgentReplyHostAction(
              request.inputs,
              caller,
              { assertTargetOwner },
              signal,
              controls,
            );
          }
          case 'github-publish-review': {
            const { runPublishReviewHostAction } =
              await import('./host-publish-review');
            return await runPublishReviewHostAction(
              request.inputs,
              caller,
              signal,
            );
          }
          case 'browser-actions': {
            const { runBrowserActionsHostAction } =
              await import('./host-browser-actions');
            return await runBrowserActionsHostAction(
              request.inputs,
              caller,
              { assertTargetOwner },
              signal,
              controls,
            );
          }
        }
      } catch (error) {
        if (error instanceof PipelineHostRefusal) {
          return {
            status: 'failure',
            failureReason: error.failureReason,
            error: error.message,
            outputs: emptyOutputsFor(request.action),
          };
        }
        if (!signal.aborted) {
          logMainProcessError('Pipeline host action failed', error);
        }
        throw error;
      }
    },
  };
}
