import type { ScheduledActivity } from '@canopy/desktop-shared/types';
import { ORCHESTRATOR_LABEL } from '@canopy/protocol';
import { APP_ADVISOR_BOT_ID } from '@canopy/protocol/chat-targets';
import { describeFiveFieldCron } from '@canopy/ui-shared/lib';
import {
  formatOneTimeTrigger,
  type WorkflowDesignerActionKind,
  type WorkflowHistoryRowActor,
} from '@canopy/ui-app/workflows';
import type { FormState } from '../../automations/form/automationFormState';
import type { PipelineEditDeepLink } from '@/stores/navigationStore';
import { getWorkspaceDisplayName } from '@/lib/workspaceDisplayName';
import type { useProjectsStore } from '@/stores/projectsStore';

type Project = ReturnType<typeof useProjectsStore.getState>['projects'][number];

export interface AutomationActionCardModel {
  readonly action: WorkflowDesignerActionKind;
  readonly title: string;
  readonly detail?: string;
  readonly workflow?: PipelineEditDeepLink;
  readonly executionId?: string;
  readonly addBlockedReason: string;
}

const ONE_ACTION =
  'A schedule does one thing. To run more steps, have it run a workflow.';
const ONE_RUN = 'It resumes one paused run, so nothing can follow it.';

function promptTitle(prompt: string): string {
  const line = prompt
    .split('\n')
    .map((part) => part.trim())
    .find((part) => part !== '');
  return line ?? 'No prompt yet';
}

function projectName(
  projects: readonly Project[],
  id: string,
): string | undefined {
  const project = projects.find((candidate) => candidate.id === id);
  return project ? getWorkspaceDisplayName(project) : undefined;
}

function workflowLink(state: FormState): PipelineEditDeepLink | undefined {
  if (state.pipelineId === '') return undefined;
  const source = state.pipelineSource;
  if (source === 'user' || source === 'bundled' || source === 'curated')
    return { pipelineId: state.pipelineId, source };
  const remoteId = state.sharedPipeline?.remoteId;
  if (source === 'shared' && remoteId !== undefined)
    return { pipelineId: state.pipelineId, sharedRemoteId: remoteId };
  return undefined;
}

export function automationActionCard(
  state: FormState,
  activity: ScheduledActivity | null,
  projects: readonly Project[],
  botName: string,
): AutomationActionCardModel {
  const saved = activity?.action;
  if (saved?.type === 'pipeline_execution_resume') {
    return {
      action: 'resume-run',
      title: saved.pipelineName,
      ...(saved.workspaceName !== undefined
        ? { detail: saved.workspaceName }
        : {}),
      executionId: saved.executionId,
      addBlockedReason: ONE_RUN,
    };
  }
  const detailOf = (id: string): { readonly detail?: string } => {
    const name = projectName(projects, id);
    return name === undefined ? {} : { detail: name };
  };
  switch (state.actionType) {
    case 'app_advisor_prompt':
      return {
        action: 'start-chat',
        title: promptTitle(state.prompt),
        detail: botName,
        addBlockedReason: ONE_ACTION,
      };
    case 'worktree_prompt':
      return {
        action: 'start-chat',
        title: promptTitle(state.prompt),
        ...detailOf(state.workspaceId),
        addBlockedReason: ONE_ACTION,
      };
    case 'standalone_prompt': {
      const place = detailOf(state.chatProjectId);
      return {
        action: 'start-chat',
        title: promptTitle(state.prompt),
        detail: place.detail ?? 'No project',
        addBlockedReason: ONE_ACTION,
      };
    }
    case 'worktree_session_prompt': {
      const target = state.worktreeSessionTarget;
      const place =
        target === undefined
          ? undefined
          : (projectName(projects, target.workspaceId) ?? target.workspaceName);
      const chat = target?.chatTitle;
      const detail =
        place !== undefined && chat !== undefined
          ? `${place} · ${chat}`
          : (chat ?? place);
      return {
        action: 'send-message',
        title: promptTitle(state.prompt),
        ...(detail !== undefined ? { detail } : {}),
        addBlockedReason: ONE_ACTION,
      };
    }
    case 'worktree_pipeline': {
      const workflow = workflowLink(state);
      return {
        action: 'run-workflow',
        title:
          state.pipelineName.trim() ||
          (state.pipelineId === '' ? 'Choose a workflow' : state.pipelineId),
        ...detailOf(state.workspaceId),
        ...(workflow ? { workflow } : {}),
        addBlockedReason: ONE_ACTION,
      };
    }
    case 'pipeline_execution_resume':
      return {
        action: 'resume-run',
        title: state.name,
        addBlockedReason: ONE_RUN,
      };
  }
}

export function automationTriggerTitle(
  state: FormState,
  locale?: string,
): string {
  if (state.triggerKind === 'cron') {
    const expression = state.cronExpression.trim();
    if (expression === '') return 'Choose a schedule';
    return describeFiveFieldCron(expression) ?? 'Custom schedule';
  }
  if (state.oneTimeDate === '' || state.oneTimeTime === '')
    return 'Choose a time';
  const runAt = new Date(
    `${state.oneTimeDate}T${state.oneTimeTime}:00`,
  ).getTime();
  const text = formatOneTimeTrigger(runAt, locale);
  return text === '' ? 'Choose a time' : `Once, ${text}`;
}

export function automationAddedBy(
  activity: ScheduledActivity | null,
  projects: readonly Project[],
): Exclude<WorkflowHistoryRowActor, { kind: 'none' }> | undefined {
  const addedBy = activity?.addedBy;
  if (addedBy === undefined) return undefined;
  if (addedBy.kind === 'person') return { kind: 'you' };
  if (addedBy.kind === 'bot')
    return {
      kind: 'bot',
      name: addedBy.botId === APP_ADVISOR_BOT_ID ? ORCHESTRATOR_LABEL : 'a Bot',
      deleted: false,
    };
  const project =
    addedBy.projectId === undefined
      ? undefined
      : projects.find((entry) => entry.id === addedBy.projectId);
  return project === undefined
    ? { kind: 'agent' }
    : { kind: 'agent', projectName: getWorkspaceDisplayName(project) };
}
