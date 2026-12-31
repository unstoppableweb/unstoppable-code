import { CORE_PLAN_INSTRUCTION_DEFINITIONS } from '@canopy/protocol/canopy-core/core/plan/operations';
import { isThinkingLevel } from '@canopy/protocol/thinking';
import type {
  RemoteControlHookRunPayload,
  RemoteControlPipelineRunPayload,
  RemoteControlPlanDetail,
  RemoteControlPlanUpdatePayload,
  RemoteControlScriptRunPayload,
} from '@canopy/protocol/remote-control/shell';
import type {
  WireAgentModelConfig,
  WireHookRunRequest,
  WireScriptRunRequest,
  WireTrackedPlan,
  WireUpdateTrackedPlanRequest,
} from './wire';

const ACTIVITY_SECTION_IDS: ReadonlySet<string> = new Set([
  'plugins',
  'summary',
  'changed-files',
  'pull-request',
  'background-processes',
  'plans',
  'pipeline-runs',
  'cost',
  'scripts',
  'hooks',
  'terminals',
  'todo',
  'mcp-servers',
  'memory',
  'notes',
  'prompts',
  'attachments',
]);

export function isActivitySectionId(value: string): boolean {
  return ACTIVITY_SECTION_IDS.has(value);
}

const PLAN_UPDATE_FIELDS =
  CORE_PLAN_INSTRUCTION_DEFINITIONS['core.plan.update'].params.shape;

export function languageForPath(pathValue: string): string | undefined {
  const basename = pathValue.split('/').pop() ?? pathValue;
  const dotIndex = basename.lastIndexOf('.');
  if (dotIndex <= 0) {
    return undefined;
  }
  const extension = basename.slice(dotIndex + 1).toLowerCase();
  return extension || undefined;
}

export function versionFrom(sizeBytes: number, modifiedAtMs: number): string {
  return `${Number(sizeBytes)}:${Math.round(Number(modifiedAtMs))}`;
}

export function rootRelativeSegments(
  relativePath: string,
  rootAbsolutePath: string,
): string[] {
  const windowsRoot =
    /^[a-z]:[\\/]/i.test(rootAbsolutePath) ||
    rootAbsolutePath.startsWith('\\\\') ||
    rootAbsolutePath.startsWith('//');
  const segments = relativePath
    .split(windowsRoot ? /[\\/]+/ : /\/+/)
    .filter((segment) => segment.length > 0 && segment !== '.');
  if (segments.some((segment) => segment === '..')) {
    throw new Error(
      `Relative path "${relativePath}" escapes the file root and was rejected.`,
    );
  }
  return segments;
}

export function joinRootPath(
  rootAbsolutePath: string,
  relativePath: string,
): string {
  if (!relativePath) {
    return rootAbsolutePath;
  }
  const root = rootAbsolutePath.replace(/[\\/]+$/, '');
  return `${root}/${rootRelativeSegments(relativePath, rootAbsolutePath).join('/')}`;
}

export function toScriptRunRequest(
  args: RemoteControlScriptRunPayload,
): WireScriptRunRequest {
  if (args.target === 'project') {
    const projectId = args.projectId ?? args.workspaceId;
    const worktreeId = args.worktreeId;
    if (!projectId || !worktreeId) {
      throw new Error(
        'script.run requires projectId and worktreeId for project-target scripts.',
      );
    }
    return {
      target: 'project',
      scriptName: args.scriptName,
      projectId,
      worktreeId,
    };
  }
  const workspaceId = args.workspaceId ?? args.projectId;
  const worktreeId = args.worktreeId;
  if (!workspaceId || !worktreeId) {
    throw new Error(
      'script.run requires workspaceId and worktreeId for workspace-target scripts.',
    );
  }
  if (args.target === 'workspace-repo') {
    if (!args.repoId) {
      throw new Error(
        'script.run requires repoId for workspace-repo-target scripts.',
      );
    }
    return {
      target: 'workspace-repo',
      scriptName: args.scriptName,
      workspaceId,
      worktreeId,
      repoId: args.repoId,
    };
  }
  return {
    target: 'workspace-root',
    scriptName: args.scriptName,
    workspaceId,
    worktreeId,
  };
}

export function toHookRunRequest(
  args: RemoteControlHookRunPayload,
): WireHookRunRequest {
  if (args.target === 'project') {
    const projectId = args.projectId ?? args.workspaceId;
    const worktreeId = args.worktreeId;
    if (!projectId || !worktreeId) {
      throw new Error(
        'hook.run requires projectId and worktreeId for project-target hooks.',
      );
    }
    return {
      target: 'project',
      triggerName: args.triggerName,
      projectId,
      worktreeId,
    };
  }
  const workspaceId = args.workspaceId ?? args.projectId;
  const worktreeId = args.worktreeId;
  if (!workspaceId || !worktreeId) {
    throw new Error(
      'hook.run requires workspaceId and worktreeId for workspace-target hooks.',
    );
  }
  if (args.target === 'workspace-repo') {
    if (!args.repoId) {
      throw new Error(
        'hook.run requires repoId for workspace-repo-target hooks.',
      );
    }
    return {
      target: 'workspace-repo',
      triggerName: args.triggerName,
      workspaceId,
      worktreeId,
      repoId: args.repoId,
    };
  }
  return {
    target: 'workspace-root',
    triggerName: args.triggerName,
    workspaceId,
    worktreeId,
  };
}

export function toAgentModelConfig(
  args: RemoteControlPipelineRunPayload,
): WireAgentModelConfig | undefined {
  const modelConfig: WireAgentModelConfig = {};
  if (isThinkingLevel(args.modelConfig?.thinkingLevel)) {
    modelConfig.thinkingLevel = args.modelConfig.thinkingLevel;
  }
  if (args.modelConfig?.speed !== undefined) {
    modelConfig.speed = args.modelConfig.speed;
    modelConfig.fastMode =
      args.modelConfig.fastMode ?? args.modelConfig.speed === 'fast';
  } else if (typeof args.modelConfig?.fastMode === 'boolean') {
    modelConfig.fastMode = args.modelConfig.fastMode;
  } else if (typeof args.codexFastModeEnabled === 'boolean') {
    modelConfig.fastMode = args.codexFastModeEnabled;
  }
  return Object.keys(modelConfig).length > 0 ? modelConfig : undefined;
}

export function toRemoteControlPlanDetail(
  plan: WireTrackedPlan,
): RemoteControlPlanDetail {
  return {
    workspaceLocalId: plan.projectId,
    worktreeLocalId: plan.worktreeId,
    planId: plan.id,
    title: plan.title,
    status: plan.reviewStatus,
    source: plan.source,
    updatedAt: plan.updatedAt,
    content: plan.content,
    body: plan.content,
    reviewStatus: plan.reviewStatus,
    approvedAt: plan.approvedAt ?? null,
    dismissedAt: plan.dismissedAt ?? null,
    hidden: plan.hidden,
    latestRevisionNumber: plan.latestRevisionNumber,
    revisionNumber: plan.latestRevisionNumber,
  };
}

export function toRequestedRemoteControlPlanDetail(
  plan: WireTrackedPlan,
  revisionNumber: number | undefined,
): RemoteControlPlanDetail | null {
  const detail = toRemoteControlPlanDetail(plan);
  if (
    revisionNumber === undefined ||
    revisionNumber === plan.latestRevisionNumber
  ) {
    return detail;
  }
  const revision = plan.revisions.find(
    (candidate) => candidate.revisionNumber === revisionNumber,
  );
  if (!revision) return null;
  return {
    ...detail,
    content: revision.content,
    body: revision.content,
    revisionNumber: revision.revisionNumber,
    source: revision.source,
    status: revision.reviewStatus,
    reviewStatus: revision.reviewStatus,
    approvedAt: revision.approvedAt ?? null,
    dismissedAt: revision.dismissedAt ?? null,
  };
}

export function toUpdateTrackedPlanRequest(
  args: RemoteControlPlanUpdatePayload,
): WireUpdateTrackedPlanRequest {
  const request: WireUpdateTrackedPlanRequest = {
    projectId: args.projectId,
    worktreeId: args.worktreeId,
    planId: args.planId,
    ...(args.content !== undefined ? { content: args.content } : {}),
    ...(args.title !== undefined ? { title: args.title } : {}),
    ...(args.linkedExecutionId !== undefined
      ? { linkedExecutionId: args.linkedExecutionId }
      : {}),
    ...(args.approvedAt !== undefined ? { approvedAt: args.approvedAt } : {}),
    ...(args.dismissedAt !== undefined
      ? { dismissedAt: args.dismissedAt }
      : {}),
    ...(args.hidden !== undefined ? { hidden: args.hidden } : {}),
    ...(args.chatId !== undefined ? { chatId: args.chatId } : {}),
    ...(args.initiationSource === 'user'
      ? { initiationSource: 'user' as const }
      : {}),
  };
  if (args.source !== undefined) {
    const source = PLAN_UPDATE_FIELDS.source.safeParse(args.source);
    if (!source.success) {
      throw new Error(`Unknown plan source "${args.source}".`);
    }
    request.source = source.data;
  }
  if (args.reviewStatus !== undefined) {
    const reviewStatus = PLAN_UPDATE_FIELDS.reviewStatus.safeParse(
      args.reviewStatus,
    );
    if (!reviewStatus.success) {
      throw new Error(`Unknown plan review status "${args.reviewStatus}".`);
    }
    request.reviewStatus = reviewStatus.data;
  }
  return request;
}
