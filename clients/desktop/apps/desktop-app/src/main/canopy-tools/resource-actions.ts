import {
  validateAutomationCreateRequest,
  validateAutomationTrigger,
} from '@canopy/desktop-shared/lib/automations';
import { agentVisibleActivity } from '../automations/credits-hold';
import { isDeepStrictEqual } from 'node:util';
import { isBotsExperimentEnabled } from '../bots/gate';
import {
  authorBotModeOrigins,
  BOT_MODE_ORIGINS_FLOOR,
  unionStoredBotModeOrigins,
} from '@canopy/protocol/bots/bot-mode-origins';
import { startedWorkRecord } from '../bots/bot-mode-origins';
import { runAgentAuthor } from '../lib/workflow-assistant-authorship';
import { workflowAuthorForAgentChat } from '../lib/workflow-provenance-author';
import { filterAutomationTargets } from '@canopy/desktop-shared/lib/workflow-target';
import { createHash } from 'node:crypto';
import {
  AUTOMATION_TURN_SCHEDULE_ERROR,
  BOT_SCHEDULE_LIMIT_ERROR,
  SCHEDULE_CHANGE_STOPPED_ERROR,
  refusesAutomationTurnScheduleMutation,
} from '../automations/schedule-mutation-policy';
import {
  portablePipelineTriggerTypes,
  workflowCreatedByRow,
  workflowProvenanceMatchesCreatedBy,
  type PipelinePackageManifestV1,
  type PipelinePackageRef,
  type WorkflowCreatedByFilter,
  type WorkflowCreatedByRow,
  type WorkflowProvenanceAuthor,
  type WorkflowProvenanceChat,
} from '@canopy/protocol/pipelines';
import type { CommittedScheduleProvenance } from '../automations/service';
import { getBotHomeDirForProjectId, getDataDir } from '../lib/paths';
import { isWorkflowOnlyTriggerTypes } from '@canopy/desktop-shared/lib/schedule-run-event';
import { pipelinePackageInstallState } from '../pipelines/pipeline-package-install-store';
import {
  provenanceChatReadDecider,
  withReadableMakerChats,
  type ProvenanceChatReadDecider,
} from '../pipelines/workflow-provenance-reads';
import { ORCHESTRATOR_LABEL } from '@canopy/protocol';
import {
  APP_ADVISOR_BOT_ID,
  botIdForProjectId,
} from '@canopy/protocol/chat-targets';
import type { AgentArtifactChangedField } from '@canopy/protocol/agent-artifacts';
import {
  analyzeSkillCapabilityPackage,
  cancelPackageAnalysis,
  createSubjectCapabilityPackage,
  updateSharedPipelinePreservingPackage,
} from '../pipelines/pipeline-package-service';
import { skillResourceContextEnabled } from '../skills/resource-lanes';
import {
  assertStoredSkillContext,
  assertSkillShareOrigin,
  filterStoredSkillContexts,
} from '../skills/skill-install-context';
import {
  assertPipelineContext,
  pipelineResourceContextEnabled,
} from '../pipelines/resource-lanes';
import {
  authorizeProjectPipelineRequest,
  readStoredPipelineContext,
} from '../pipelines/pipeline-install-context';
import { readdir, readFile, realpath } from 'node:fs/promises';
import * as path from 'node:path';
import * as yaml from 'js-yaml';
import type { BrowserWindow } from 'electron';
import {
  CANOPY_CLOUD_DISPLAY_NAME,
  CANOPY_CLOUD_SERVER_ID,
} from '@canopy/desktop-shared/constants/canopy-cloud';
import {
  buildAutomationArtifactReceipt,
  buildAutomationRunArtifactReceipt,
  buildPipelineRunArtifactReceipt,
  buildCapabilityReferenceArtifactReceipt,
  automationChangedFields,
  buildPipelineArtifactReceipt,
  buildSkillArtifactReceipt,
  createAgentArtifactDedupeKey,
  normalizeAgentResourceError,
  withAgentArtifacts as withTransportAgentArtifacts,
} from '@canopy/desktop-shared/lib/agent-artifacts';
import {
  AGENT_AUTOMATION_IF_COMMAND_POLICY_ERROR,
  AGENT_AUTOMATION_SHARED_WORKFLOW_DELETE_POLICY_ERROR,
  agentWorkflowRestrictionError,
  type AgentAutomationPolicyAction,
  type AgentWorkflowRestriction,
  hasAutomationFullAccess,
  isAgentAutomationPause,
  validateAgentAutomationCreatePolicy,
  validateAgentAutomationRunPolicy,
  validateAgentAutomationUpdatePolicy,
} from '@canopy/desktop-shared/lib/agent-automation-policy';
import {
  isGlobalPipelineAutomationAction,
  pipelineAutomationTargetSummary,
} from '@canopy/desktop-shared/lib/automation-pipeline-target';
import {
  ownedWorkflowRestriction,
  validateAgentPipelineMutationPolicy,
} from '@canopy/desktop-shared/lib/agent-pipeline-policy';
import { parsePipelineText } from '@canopy/execution-engine/pipelines/parse-pipeline';
import { normalizePipeline } from '@canopy/execution-engine/pipelines/normalize-pipeline';
import { getTriggerTypes } from '@canopy/execution-engine/types/pipeline';
import type {
  AppAdvisorActionError,
  AppAdvisorActionResponse,
  AppAdvisorJson,
  AutomationsListResponse,
  AutomationAction,
  AutomationUpdateRequest,
  ScheduledActivity,
} from '@canopy/desktop-shared/types';
import { APP_ADVISOR_PROJECT_ID } from '@canopy/desktop-shared/types';
import type {
  Pipeline,
  PipelineAgentAuthor,
  PipelineData,
  PipelineInfo,
  PipelineTurnOrigin,
  SharedPipelineDetail,
} from '@canopy/execution-engine/types/pipeline';
import { readTurnOrigin } from '../remote-control/host/remote-turn';
import type { DispatchActionArgs } from './definitions';
import { getSharedPipelineSaveImpact } from '../pipelines/shared-pipeline-save-impact';
import {
  assertCanopyCloudCapability,
  CanopyCloudClientError,
} from '../canopy-cloud/client';
import { isPathInside } from '../lib/path-safety';
import {
  agentPolicyAction,
  scheduleApprovalConfiguration,
  withResolvedWorktreeReferences,
  type ScheduleApprovalConfiguration,
} from '../automations/owned-chat-projection';
import type {
  recordRoutineChange,
  RoutineChangeApplied,
} from '../automations/routine-change-undo';
import {
  isOwnedPipelineHiddenFromAgent,
  ownedPipelineId,
  ownsOrchestratorPromptPipeline,
} from '../automations/owned-pipeline';
import {
  installSuccessor,
  isSharedByOtherSchedules,
  possibleStoredSchedulePipelineId,
  scheduledUserPipelineId,
  targetsAgentHiddenPipeline,
  userPipelineMetadata,
} from '../automations/workflow-schedules';
import {
  isPipelineLocalMetadataReadable,
  readUserPipelineMetadata,
} from '../pipelines/pipeline-local-metadata-store';
import { strictestOrigin } from '../pipelines/browser-step-remote-runs';
import {
  captureBackgroundExecutionContext,
  scopeAutomationsToSelectedContext,
} from '../services/background-execution-context';
import {
  assertResourceContextSnapshot,
  resourceContextEnabled,
  resourceContextSnapshot,
} from '../lib/resource-context';
import {
  ADVISOR_ACCESS_DISABLED,
  advisorAccessDisabledMessage,
  advisorAccessLabel,
  decideAppAdvisorAccessForCaller,
  type AppAdvisorAccessDecision,
} from '../lib/app-advisor-project-agent-access';
import {
  decideSameOwnerAccess,
  resolveAutomationTargetProject,
  resolveProjectSavedOwner,
  type ProjectOwnerTarget,
  type ResolvedProjectOwner,
  type SameOwnerDecision,
} from '../lib/project-owner';
import { isClaudeTuiChatsEnabled } from '../lib/claude-tui-chats';
import { getWorkspaceContextService } from '../lib/workspace-context-service';
import {
  serializeWorkspaceContext,
  type WorkspaceContext,
} from '@canopy/protocol/workspace-context';
import { readPreferencesFile } from '../lib/preferences-store';
import { refreshInvocableInventoryAfterMutation } from '../plugins/invocable-inventory-service';
import type { ProjectDiscoveryCaller } from '../project-discovery';
import {
  canonicalProjectTaskId,
  canonicalWorktreeFields,
} from '../project-discovery/task-reference';
import * as pipelineStore from '../pipelines/pipeline-service';
import {
  deleteUserPipeline,
  duplicatePipelineDefinition,
  isPipelineDefinitionNotFound,
  PIPELINE_DEFINITION_AGENT_CALLER,
  pipelineSourceFailure,
  readDesktopPipelineSnapshot,
  saveUserPipeline,
  type RequiredUserPipelineMarker,
  type UserPipelineWriteResult,
  setPipelineDefinitionEnabled,
} from '../canopy-runtime/pipeline-definition-dispatch';
import {
  createSharedPipeline,
  deleteSharedPipeline,
  getSharedPipeline,
  getSharedPipelineForExecutionContext,
} from '../pipelines/canopy-server-client';
import {
  discoverProjectPipelines,
  loadProjectPipelineWithinBounds,
} from '../pipelines/project-pipeline-discovery';
import {
  withPipelineCrudTelemetry,
  type PipelineCrudTelemetryContext,
} from '../pipelines/instrumentation';
import {
  agentPipelineOwnerContext,
  getUserPipelineOwner,
  validatePipelineOwnerTargetsOnSave,
} from '../pipelines/pipeline-owner-policy';
import * as skillService from '../skills/skill-service';
import {
  listSkillFilesThroughCore,
  saveCustomSkillThroughCore,
} from '../canopy-runtime/skill-catalog-dispatch';
import {
  customSkillCreateFiles,
  mergeCustomSkillActionFiles,
} from '@canopy/desktop-shared/lib/custom-skill-action-files';
import { skillPackageHasContent } from '@canopy/desktop-shared/lib/skill-package-content';
import type { SkillEditableFile } from '@canopy/desktop-shared/types/skills';
import { notifyRenderersSkillsChanged } from '../skills/skill-change-events';
import {
  createSharedSkill,
  deleteSharedSkill,
  getSharedSkill,
  listSharedSkills,
  updateSharedSkill,
} from '../skills/canopy-server-client';
import {
  CUSTOM_SOURCE_ID,
  getSkillDir,
  isCustomSourceId,
} from '../skills/paths';

const RESOURCE_ACTION_TYPE_LIST = [
  'skills.list',
  'skills.read',
  'skills.read_file',
  'skills.create_custom',
  'skills.update_custom',
  'skills.delete_custom',
  'skills.list_shared',
  'skills.read_shared',
  'skills.share_custom',
  'skills.import_shared',
  'skills.update_shared',
  'skills.delete_shared',
  'pipeline.create',
  'pipeline.update',
  'pipeline.delete',
  'pipeline.duplicate',
  'pipeline.share',
  'pipeline.update_shared',
  'pipeline.delete_shared',
  'pipeline.set_enabled',
  'automation.list',
  'automation.get',
  'automation.create',
  'automation.update',
  'automation.disable',
  'automation.delete',
  'automation.run_now',
] as const;

type AgentResourceActionType = (typeof RESOURCE_ACTION_TYPE_LIST)[number];

const RESOURCE_ACTION_TYPES: ReadonlySet<string> = new Set(
  RESOURCE_ACTION_TYPE_LIST,
);

export type AgentResourceAction = Extract<
  DispatchActionArgs['action'],
  { type: AgentResourceActionType }
>;

export interface AgentResourceActionRuntime {
  projectId: string;
  worktreeId: string;
  chatId: string;
  cwd: string;
  repoId?: string;
  executionScope?: 'worktree' | 'directory';
  getWindow: () => BrowserWindow | null;
  definitionScope?: { workspaceId?: string };
  authorChat?: { projectId: string; worktreeId: string; chatId: string };
  approvalChat?: { projectId: string; worktreeId: string; chatId: string };
  signal?: AbortSignal;
  scheduleChange?: AgentScheduleChangeContext;
  pinnedCallerOwner?: WorkspaceContext;
  personTurn?: true;
}

export interface AgentScheduleChangeContext {
  hostFollowUp?: true;
}

export function isAgentResourceAction(action: {
  type: string;
}): action is AgentResourceAction {
  return RESOURCE_ACTION_TYPES.has(action.type);
}

function definitionScope(runtime: AgentResourceActionRuntime): {
  workspaceId?: string;
} {
  return runtime.definitionScope ?? { workspaceId: runtime.projectId };
}

function authorChatForRuntime(
  runtime: AgentResourceActionRuntime,
): PipelineAgentAuthor['chat'] {
  return (
    runtime.authorChat ?? {
      projectId: runtime.projectId,
      worktreeId: runtime.worktreeId,
      chatId: runtime.chatId,
    }
  );
}

async function agentAuthorForRuntime(
  runtime: AgentResourceActionRuntime,
): Promise<PipelineAgentAuthor> {
  const chat = authorChatForRuntime(runtime);
  return {
    chat,
    recordedAt: new Date().toISOString(),
    ...(await startedWorkRecord(chat)),
  };
}

const turnOriginOf = (
  runtime: AgentResourceActionRuntime,
): Promise<PipelineTurnOrigin> =>
  readTurnOrigin(runtime.approvalChat ?? authorChatForRuntime(runtime));

async function scheduleWriteAuthor(
  runtime: AgentResourceActionRuntime,
): Promise<{
  agentAuthor: PipelineAgentAuthor | null;
  provenance: WorkflowProvenanceAuthor;
}> {
  return {
    agentAuthor: runtime.personTurn
      ? null
      : {
          ...(await agentAuthorForRuntime(runtime)),
          turnOrigin: await turnOriginOf(runtime),
        },
    provenance: workflowAuthorForAgentChat(authorChatForRuntime(runtime)),
  };
}

type CopiedWorkflow = Pick<
  PipelineAgentAuthor,
  'turnOrigin' | 'botModeOrigins'
>;

async function copiedWorkflow(pipelineId: string): Promise<CopiedWorkflow> {
  const metadata = await readUserPipelineMetadata(pipelineId);
  if (metadata === undefined || metadata.markerWritePending)
    return { turnOrigin: 'unknown', botModeOrigins: BOT_MODE_ORIGINS_FLOOR };
  const { agentAuthor } = metadata;
  return {
    turnOrigin:
      agentAuthor === undefined
        ? 'local'
        : (agentAuthor.turnOrigin ?? 'unknown'),
    botModeOrigins: authorBotModeOrigins(runAgentAuthor(agentAuthor)),
  };
}

async function agentPipelineMarker(
  runtime: AgentResourceActionRuntime,
  owner?: string,
  copied: CopiedWorkflow = {},
): Promise<RequiredUserPipelineMarker> {
  const writer = await agentAuthorForRuntime(runtime);
  const author = {
    ...writer,
    turnOrigin: strictestOrigin(
      copied.turnOrigin ?? 'local',
      await turnOriginOf(runtime),
    ),
    ...(copied.botModeOrigins && {
      botModeOrigins: unionStoredBotModeOrigins(
        copied.botModeOrigins,
        authorBotModeOrigins(writer),
      ),
    }),
  };
  return {
    author,
    owner,
    provenance: workflowAuthorForAgentChat(author.chat),
  };
}

async function saveAgentProjectCopy(
  info: PipelineInfo,
  runtime: AgentResourceActionRuntime,
  input: { name: string; description: string; icon: string; content: Pipeline },
  marker: RequiredUserPipelineMarker,
): Promise<UserPipelineWriteResult> {
  if (pipelineResourceContextEnabled()) {
    if (!info.filePath)
      return {
        success: false,
        error: 'Workflow unavailable (unknown-provenance)',
      };
    const { owner, projectId } = await authorizeProjectPipelineRequest({
      id: info.id,
      cwd: runtime.cwd,
      filePath: info.filePath,
    });
    if (projectId !== runtime.projectId || owner.type === 'organization')
      return {
        success: false,
        error: 'Workflow unavailable (context-mismatch)',
      };
  }
  return saveUserPipeline(input, PIPELINE_DEFINITION_AGENT_CALLER, marker);
}

function json(value: unknown): AppAdvisorJson {
  const cloned: unknown = JSON.parse(JSON.stringify(value));
  return isAppAdvisorJson(cloned) ? cloned : null;
}

function isJsonObject(value: unknown): value is { [key: string]: unknown } {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isAppAdvisorJson(value: unknown): value is AppAdvisorJson {
  if (value === null) return true;
  if (
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  ) {
    return true;
  }
  if (Array.isArray(value)) return value.every(isAppAdvisorJson);
  return isJsonObject(value) && Object.values(value).every(isAppAdvisorJson);
}

function ok(result?: unknown): AppAdvisorActionResponse {
  return {
    requestId: '',
    ok: true,
    ...(result === undefined ? {} : { result: json(result) }),
  };
}

function withAgentArtifacts(
  response: AppAdvisorActionResponse,
  receipts: readonly unknown[],
): AppAdvisorActionResponse {
  if (!response.ok || !isJsonObject(response.result)) return response;
  const attached = withTransportAgentArtifacts(
    { ...response, ok: true as const, result: response.result },
    receipts,
  );
  return { ...attached, result: json(attached.result) };
}

export async function withAgentPipelineTelemetry(
  context: PipelineCrudTelemetryContext,
  operation: () => AppAdvisorActionResponse | Promise<AppAdvisorActionResponse>,
): Promise<AppAdvisorActionResponse> {
  const instrumented = await withPipelineCrudTelemetry(context, async () => {
    const response = await operation();
    return response.ok
      ? { success: true as const, data: response }
      : {
          success: false as const,
          error: response.error?.message ?? 'Pipeline action failed.',
          data: response,
        };
  });
  return instrumented.data;
}

function failure(
  code: AppAdvisorActionError['code'],
  message: string,
  retryable = false,
): AppAdvisorActionResponse {
  const normalized = normalizeAgentResourceError(
    { code, message, retryable },
    code === 'not_found' ? 'not_found' : 'validation_failed',
  );
  return { requestId: '', ok: false, error: normalized };
}

const ORGANIZATION_SHARE_CONTEXT_MESSAGE =
  'Choose an organization from the context switcher above the account in the sidebar, or pass organizationId, to share with an organization.';

type ShareOrganizationResolution =
  | { ok: true; organizationId: string | undefined }
  | { ok: false; response: AppAdvisorActionResponse };

async function selectedWorkspaceContext(): Promise<WorkspaceContext> {
  const service = getWorkspaceContextService();
  await service.initialize();
  await service.whenIdle();
  return service.getState().context;
}

async function resolveActionShareOrganization(action: {
  shareScope?: 'private' | 'team' | 'organization';
  organizationId?: string;
}): Promise<ShareOrganizationResolution> {
  if (action.shareScope !== 'organization' || action.organizationId) {
    return { ok: true, organizationId: action.organizationId };
  }
  const context = pipelineResourceContextEnabled()
    ? await selectedWorkspaceContext()
    : undefined;
  if (context?.kind === 'organization') {
    return { ok: true, organizationId: context.organizationId };
  }
  return {
    ok: false,
    response: {
      requestId: '',
      ok: false,
      error: {
        code: 'surface_unavailable',
        message: ORGANIZATION_SHARE_CONTEXT_MESSAGE,
        retryable: false,
      },
    },
  };
}

function ipcFailure(message: string): AppAdvisorActionResponse {
  const lower = message.toLowerCase();
  if (lower.includes('not found') || lower.includes('does not exist')) {
    return failure('not_found', message);
  }
  if (
    lower.includes('built-in') ||
    lower.includes('bundled') ||
    lower.includes('read-only') ||
    lower.includes('readonly')
  ) {
    return failure('read_only_source', message);
  }
  return failure('validation_failed', message);
}

async function withScheduleMakers<
  T extends {
    activities: readonly { id: string }[];
    recentRuns: readonly { activityId: string }[];
  },
>(
  listed: T,
  createdBy: WorkflowCreatedByFilter | undefined,
  caller: WorkflowProvenanceChat,
  service: {
    committedScheduleProvenance(): Promise<CommittedScheduleProvenance>;
  },
  canReadChat: ProvenanceChatReadDecider,
): Promise<T> {
  const committed = await service.committedScheduleProvenance();
  const logs = new Map(
    committed.schedules.map((schedule) => [schedule.scheduleId, schedule.log]),
  );
  const chat: WorkflowProvenanceChat = {
    projectId: caller.projectId,
    worktreeId: caller.worktreeId,
    chatId: caller.chatId,
  };
  const activities = await withReadableMakerChats<
    T['activities'][number] & { createdBy?: WorkflowCreatedByRow }
  >(
    listed.activities
      .filter(
        (activity) =>
          createdBy === undefined ||
          workflowProvenanceMatchesCreatedBy(
            logs.get(activity.id),
            createdBy,
            chat,
          ),
      )
      .map((activity) => {
        const row = workflowCreatedByRow(logs.get(activity.id));
        return row ? { ...activity, createdBy: row } : activity;
      }),
    canReadChat,
  );
  const kept = new Set(activities.map((activity) => activity.id));
  return {
    ...listed,
    activities,
    recentRuns: listed.recentRuns.filter((run) => kept.has(run.activityId)),
  };
}

export function agentResourceActionFailure(
  cause: unknown,
): AppAdvisorActionResponse {
  if (cause instanceof CanopyCloudClientError) {
    if (cause.code === 'unsupported-capability') {
      return failure('missing_capability', cause.message);
    }
    if (
      cause.code === 'cloud-not-configured' ||
      cause.code === 'missing-api-key'
    ) {
      return failure('authentication_failed', cause.message);
    }
    if (cause.status === 401)
      return failure('authentication_failed', cause.message);
    if (cause.status === 403)
      return failure('authorization_conflict', cause.message);
    if (cause.status === 404) return failure('not_found', cause.message);
    if (cause.status === 409 || cause.status === 412) {
      return failure(
        cause.message.toLowerCase().includes('hash')
          ? 'stale_content_hash'
          : 'authorization_conflict',
        cause.message,
      );
    }
    if (cause.code === 'network-error') {
      return failure('validation_failed', cause.message, true);
    }
  }
  return ipcFailure(cause instanceof Error ? cause.message : String(cause));
}

function clampLimit(
  value: number | undefined,
  fallback = 20,
  maximum = 100,
): number {
  return Math.max(1, Math.min(maximum, Math.floor(value ?? fallback)));
}

function matches(query: string | undefined, ...values: string[]): boolean {
  const tokens = (query ?? '')
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  const haystack = values.join(' ').toLowerCase();
  return tokens.every((token) => haystack.includes(token));
}

async function assertSkillsCapability(): Promise<void> {
  await assertCanopyCloudCapability('skills-crud-v1');
}

async function assertPipelinesCapability(): Promise<void> {
  await assertCanopyCloudCapability('pipelines-crud-v1');
}

export function skillReceipt(args: {
  operation: string;
  sourceId?: string;
  installedName?: string;
  sharedSkillId?: string;
  name: string;
  description?: string;
  shareScope?: 'private' | 'team' | 'organization';
  owner?: {
    type: 'user' | 'team' | 'organization';
    id: string;
    name: string | null;
  };
  canUpdate: boolean;
  oldInstalledName?: string;
}): ReturnType<typeof buildSkillArtifactReceipt> {
  if (args.sourceId && args.installedName) {
    return buildSkillArtifactReceipt({
      operation: args.operation,
      source: 'installed',
      sourceId: args.sourceId,
      installedName: args.installedName,
      ...(args.sharedSkillId ? { sharedSkillId: args.sharedSkillId } : {}),
      name: args.name,
      ...(args.description ? { description: args.description } : {}),
      ...(args.shareScope ? { shareScope: args.shareScope } : {}),
      canUpdate: args.canUpdate,
      ...(args.oldInstalledName && args.oldInstalledName !== args.installedName
        ? {
            aliases: [
              createAgentArtifactDedupeKey(
                'skill',
                'installed',
                args.sourceId,
                args.oldInstalledName,
              ),
            ],
          }
        : {}),
      navigationTarget: {
        kind: 'installed_skill',
        sourceId: args.sourceId,
        skillName: args.installedName,
      },
    });
  }
  if (!args.sharedSkillId) {
    throw new Error('A shared skill receipt requires a shared skill id.');
  }
  return buildSkillArtifactReceipt({
    operation: args.operation,
    source: 'shared',
    sharedSkillId: args.sharedSkillId,
    name: args.name,
    ...(args.description ? { description: args.description } : {}),
    ...(args.shareScope ? { shareScope: args.shareScope } : {}),
    ...(args.owner
      ? {
          owner: {
            type: args.owner.type,
            id: args.owner.id,
            ...(args.owner.name ? { name: args.owner.name } : {}),
          },
        }
      : {}),
    canUpdate: args.canUpdate,
    navigationTarget: { kind: 'shared_skill', skillId: args.sharedSkillId },
  });
}

async function skillAction(
  action: AgentResourceAction,
): Promise<AppAdvisorActionResponse | null> {
  switch (action.type) {
    case 'skills.list': {
      const result = skillService.loadSkills();
      if (result.success && result.data)
        result.data = await filterStoredSkillContexts(result.data);
      if (!result.success || !result.data)
        return ipcFailure(result.error ?? 'Failed to list skills.');
      const skills = result.data
        .filter((skill) => !action.customOnly || skill.custom === true)
        .filter((skill) =>
          matches(action.query, skill.name, skill.description, skill.sourceId),
        )
        .slice(0, clampLimit(action.limit, 20, 200));
      return ok({ skills, returned: skills.length });
    }
    case 'skills.read': {
      await assertStoredSkillContext(`${action.sourceId}/${action.skillName}`);
      const result = skillService.readSkillContent(
        action.sourceId,
        action.skillName,
      );
      return result.success
        ? withAgentArtifacts(
            ok({
              sourceId: action.sourceId,
              skillName: action.skillName,
              content: result.data,
            }),
            [
              buildCapabilityReferenceArtifactReceipt({
                operation: action.type,
                itemKind: 'skill',
                source: 'installed',
                sourceId: `${action.sourceId}/${action.skillName}`,
                name: action.skillName,
                sourceLabel: 'Installed',
                state: 'installed',
                relation: 'found',
                navigationTarget: {
                  kind: 'installed_skill',
                  sourceId: action.sourceId,
                  skillName: action.skillName,
                },
              }),
            ],
          )
        : ipcFailure(result.error ?? 'Failed to read skill.');
    }
    case 'skills.read_file': {
      const result = await skillService.readSkillFile(
        action.sourceId,
        action.skillName,
        action.filePath,
      );
      return result.success
        ? ok({
            sourceId: action.sourceId,
            skillName: action.skillName,
            filePath: action.filePath,
            file: result.data,
          })
        : ipcFailure(result.error ?? 'Failed to read skill file.');
    }
    case 'skills.create_custom': {
      const result = await saveCustomSkillThroughCore({
        name: action.name,
        description: action.description,
        body: action.body,
        ...(action.extraMetadata
          ? { extraMetadata: action.extraMetadata }
          : {}),
        ...(action.files
          ? { files: customSkillCreateFiles(action.files) }
          : {}),
      });
      if (!result.success || !result.data)
        return ipcFailure(result.error ?? 'Failed to create skill.');
      refreshInvocableInventoryAfterMutation('agent:skills:create-custom');
      notifyRenderersSkillsChanged();
      return withAgentArtifacts(ok({ skill: result.data }), [
        skillReceipt({
          operation: action.type,
          sourceId: CUSTOM_SOURCE_ID,
          installedName: result.data.name,
          name: result.data.name,
          description: action.description,
          canUpdate: true,
        }),
      ]);
    }
    case 'skills.update_custom': {
      await assertStoredSkillContext(
        `${CUSTOM_SOURCE_ID}/${action.originalName}`,
      );
      const saved = await serializeAgentSkillUpdate(
        async (): Promise<
          | { response: AppAdvisorActionResponse }
          | {
              result: Awaited<ReturnType<typeof saveCustomSkillThroughCore>>;
              frontmatter: Record<string, unknown>;
            }
        > => {
          const current = skillService.readSkillContent(
            CUSTOM_SOURCE_ID,
            action.originalName,
          );
          if (!current.success || !current.data)
            return {
              response: ipcFailure(current.error ?? 'Custom skill not found.'),
            };
          const frontmatter = current.data.frontmatter;
          let files: SkillEditableFile[] | undefined;
          if (action.files !== undefined || action.removeFiles !== undefined) {
            const listed = await listSkillFilesThroughCore(
              CUSTOM_SOURCE_ID,
              action.originalName,
            );
            if (!listed.success || !listed.data)
              return {
                response: ipcFailure(listed.error ?? 'Custom skill not found.'),
              };
            const merged = mergeCustomSkillActionFiles({
              existingFiles: listed.data.files,
              truncated: listed.data.truncated,
              folder: listed.data.folder,
              ...(action.files ? { files: action.files } : {}),
              ...(action.removeFiles
                ? { removeFiles: action.removeFiles }
                : {}),
            });
            if ('error' in merged)
              return { response: ipcFailure(merged.error) };
            files = merged.files;
          }
          const result = await saveCustomSkillThroughCore({
            originalName: action.originalName,
            name: action.name ?? action.originalName,
            description:
              action.description ??
              (typeof frontmatter.description === 'string'
                ? frontmatter.description
                : ''),
            body: action.body ?? current.data.body,
            ...(action.extraMetadata
              ? { extraMetadata: action.extraMetadata }
              : { preservedMetadata: frontmatter }),
            ...(files ? { files } : {}),
          });
          return { result, frontmatter };
        },
      );
      if ('response' in saved) return saved.response;
      const { result, frontmatter } = saved;
      if (!result.success || !result.data)
        return ipcFailure(result.error ?? 'Failed to update skill.');
      refreshInvocableInventoryAfterMutation('agent:skills:update-custom');
      notifyRenderersSkillsChanged();
      return withAgentArtifacts(
        ok({ skill: result.data, originalName: action.originalName }),
        [
          skillReceipt({
            operation: action.type,
            sourceId: CUSTOM_SOURCE_ID,
            installedName: result.data.name,
            oldInstalledName: action.originalName,
            name: result.data.name,
            description:
              action.description ??
              (typeof frontmatter.description === 'string'
                ? frontmatter.description
                : undefined),
            canUpdate: true,
          }),
        ],
      );
    }
    case 'skills.delete_custom': {
      const localId = `${CUSTOM_SOURCE_ID}/${action.name}`;
      await assertStoredSkillContext(localId);
      const result = await skillService.removeSkillForContext(
        CUSTOM_SOURCE_ID,
        action.name,
        undefined,
        () => assertStoredSkillContext(localId),
      );
      if (!result.success)
        return ipcFailure(result.error ?? 'Failed to delete skill.');
      refreshInvocableInventoryAfterMutation('agent:skills:delete-custom');
      notifyRenderersSkillsChanged();
      return ok({ name: action.name, deleted: true });
    }
    case 'skills.list_shared': {
      await assertSkillsCapability();
      return ok(
        await listSharedSkills({
          query: action.query,
          limit: clampLimit(action.limit),
          cursor: action.cursor,
          createdBy: action.createdBy,
        }),
      );
    }
    case 'skills.read_shared': {
      await assertSkillsCapability();
      const skill = await getSharedSkill(action.skillId);
      return withAgentArtifacts(ok({ skill }), [
        buildCapabilityReferenceArtifactReceipt({
          operation: action.type,
          itemKind: 'skill',
          source: 'shared',
          sourceId: skill.id,
          name: skill.name,
          description: skill.description,
          sourceLabel: 'Shared',
          state: 'available',
          relation: 'found',
          navigationTarget: { kind: 'shared_skill', skillId: skill.id },
        }),
      ]);
    }
    case 'skills.share_custom': {
      const shareOrganization = await resolveActionShareOrganization(action);
      if (!shareOrganization.ok) return shareOrganization.response;
      await assertSkillsCapability();
      const local = skillService.loadSkills();
      if (local.success && local.data)
        local.data = await filterStoredSkillContexts(local.data);
      const info = local.success
        ? local.data?.find(
            (skill) =>
              isCustomSourceId(skill.sourceId) && skill.name === action.name,
          )
        : undefined;
      if (!info)
        return failure(
          'not_found',
          `Custom skill ${action.name} was not found.`,
        );
      const rawSkill = await skillService.readRawSkill(action.name);
      const packaged = await packageCustomSkillForAgentShare(
        action.name,
        rawSkill,
      );
      if (!packaged.ok) return packaged.response;
      const shared = await createSharedSkill({
        ...(skillResourceContextEnabled()
          ? { sourceSkillId: `${CUSTOM_SOURCE_ID}/${action.name}` }
          : {}),
        rawSkill,
        ...packaged.fields,
        expectedSourceSha256: sha256Hex(rawSkill),
        shareScope: action.shareScope,
        teamId: action.teamId,
        organizationId: shareOrganization.organizationId,
      });
      return withAgentArtifacts(ok({ skill: shared }), [
        skillReceipt({
          operation: action.type,
          sharedSkillId: shared.id,
          name: shared.name,
          description: shared.description,
          shareScope: shared.shareScope,
          owner: shared.owner.type === 'system' ? undefined : shared.owner,
          canUpdate: shared.canUpdate,
        }),
      ]);
    }
    case 'skills.import_shared': {
      await assertSkillsCapability();
      const shared = await getSharedSkill(action.skillId);
      const installed = await skillService.writeRawSkillForContext({
        sourceRemoteId: shared.id,
        skillName: shared.name,
        rawSkill: shared.rawSkill,
      });
      refreshInvocableInventoryAfterMutation('agent:skills:import-shared');
      notifyRenderersSkillsChanged();
      return withAgentArtifacts(
        ok({ skill: installed, sharedSkillId: shared.id }),
        [
          skillReceipt({
            operation: action.type,
            sourceId: CUSTOM_SOURCE_ID,
            installedName: installed.skillName,
            sharedSkillId: shared.id,
            name: installed.skillName,
            description: shared.description,
            shareScope: shared.shareScope,
            canUpdate: true,
          }),
        ],
      );
    }
    case 'skills.update_shared': {
      await assertSkillsCapability();
      const current = await getSharedSkill(action.skillId);
      if (!current.canUpdate)
        return failure(
          'authorization_conflict',
          'You do not have permission to update this shared skill.',
        );
      const local = skillService.loadSkills();
      if (local.success && local.data)
        local.data = await filterStoredSkillContexts(local.data);
      const info = local.success
        ? local.data?.find(
            (skill) =>
              isCustomSourceId(skill.sourceId) && skill.name === action.name,
          )
        : undefined;
      if (!info)
        return failure(
          'not_found',
          `Custom skill ${action.name} was not found.`,
        );
      await assertSkillShareOrigin(
        `${CUSTOM_SOURCE_ID}/${action.name}`,
        current.owner,
      );
      const rawSkill = await skillService.readRawSkill(action.name);
      const packaged = await packageCustomSkillForAgentShare(
        action.name,
        rawSkill,
      );
      if (!packaged.ok) return packaged.response;
      const shared = await updateSharedSkill({
        ...(skillResourceContextEnabled()
          ? { sourceSkillId: `${CUSTOM_SOURCE_ID}/${action.name}` }
          : {}),
        skillId: action.skillId,
        rawSkill,
        ...packaged.fields,
        expectedSourceSha256: sha256Hex(rawSkill),
        expectedContentHash: current.contentHash,
      });
      return withAgentArtifacts(ok({ skill: shared }), [
        skillReceipt({
          operation: action.type,
          sharedSkillId: shared.id,
          name: shared.name,
          description: shared.description,
          shareScope: shared.shareScope,
          owner: shared.owner.type === 'system' ? undefined : shared.owner,
          canUpdate: shared.canUpdate,
        }),
      ]);
    }
    case 'skills.delete_shared': {
      await assertSkillsCapability();
      const current = await getSharedSkill(action.skillId);
      if (!current.canDelete)
        return failure(
          'authorization_conflict',
          'You do not have permission to delete this shared skill.',
        );
      await deleteSharedSkill({ skillId: action.skillId });
      try {
        await skillService.clearSkillRemoteMetadataByRemoteId(action.skillId);
      } catch {
        return failure(
          'validation_failed',
          "The shared copy was deleted, but its link on this computer couldn't be cleared.",
        );
      }
      return ok({ skillId: action.skillId, deleted: true });
    }
    default:
      return null;
  }
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

let agentSkillUpdates: Promise<unknown> = Promise.resolve();

function serializeAgentSkillUpdate<T>(run: () => Promise<T>): Promise<T> {
  const next = agentSkillUpdates.then(run, run);
  agentSkillUpdates = next.catch(() => undefined);
  return next;
}

type AgentSkillSharePackage =
  | {
      ok: true;
      fields: {
        capabilityPackage?: PipelinePackageRef;
        committedPackageUploadId?: string;
      };
    }
  | { ok: false; response: AppAdvisorActionResponse };

async function hasSupportingEntries(skillName: string): Promise<boolean> {
  try {
    const entries = await readdir(getSkillDir(CUSTOM_SOURCE_ID, skillName));
    return entries.some((entry) => entry !== 'SKILL.md');
  } catch {
    return true;
  }
}

function agentShareRefusal(
  skillName: string,
  reason: string,
): AgentSkillSharePackage {
  return {
    ok: false,
    response: failure(
      'validation_failed',
      `Skill ${skillName} needs a person's review before it can be shared. ${reason} Use sharing.open_dialog to open the share dialog.`,
    ),
  };
}

function packagesOnlyTheSkill(manifest: PipelinePackageManifestV1): boolean {
  return manifest.resources.every(
    (resource) =>
      resource.kind === 'standalone_skill' &&
      resource.dependencyResourceIds.length === 0 &&
      resource.trees.length > 0 &&
      resource.trees.every((tree) =>
        tree.entries.some(
          (entry) =>
            entry.path === 'SKILL.md' &&
            entry.sha256 === manifest.pipelineContentHash,
        ),
      ),
  );
}

async function packageCustomSkillForAgentShare(
  skillName: string,
  rawSkill: string,
): Promise<AgentSkillSharePackage> {
  if (!(await hasSupportingEntries(skillName))) return { ok: true, fields: {} };
  const summary = await analyzeSkillCapabilityPackage(
    { sourceId: CUSTOM_SOURCE_ID, skillName, rawSkill },
    { persistDismissals: false },
  );
  const manifest = summary.manifest;
  if (summary.state !== 'ready') {
    await cancelPackageAnalysis(summary.analysisId).catch(() => undefined);
    return agentShareRefusal(
      skillName,
      summary.blockers
        .slice(0, 5)
        .map((blocker) => blocker.message)
        .join(' '),
    );
  }
  const hasContent = skillPackageHasContent(manifest);
  if (!hasContent || !manifest) {
    await cancelPackageAnalysis(summary.analysisId).catch(() => undefined);
    return { ok: true, fields: {} };
  }
  if (!packagesOnlyTheSkill(manifest)) {
    await cancelPackageAnalysis(summary.analysisId).catch(() => undefined);
    return agentShareRefusal(
      skillName,
      'It uses other skills or tools that would be shared with it.',
    );
  }
  try {
    const committed = await createSubjectCapabilityPackage({
      analysisId: summary.analysisId,
      selectedOptionalResourceIds: [],
    });
    return { ok: true, fields: committed };
  } finally {
    await cancelPackageAnalysis(summary.analysisId).catch(() => undefined);
  }
}

function sharedPipelineRemoteId(id: string | undefined): string | undefined {
  if (!id) return undefined;
  const prefix = `shared:${CANOPY_CLOUD_SERVER_ID}:`;
  if (!id.startsWith(prefix)) return undefined;
  const remoteId = id.slice(prefix.length);
  return remoteId || undefined;
}

function resolveSharedPipelineMutationTarget(action: {
  pipelineId?: string;
  remoteId?: string;
}): { remoteId: string } | { response: AppAdvisorActionResponse } {
  const pipelineRemoteId = sharedPipelineRemoteId(action.pipelineId);
  if (action.pipelineId !== undefined && !pipelineRemoteId) {
    return {
      response: failure(
        'validation_failed',
        'Provide remoteId or a shared pipelineId for this server.',
      ),
    };
  }
  if (
    action.remoteId !== undefined &&
    pipelineRemoteId !== undefined &&
    action.remoteId !== pipelineRemoteId
  ) {
    return {
      response: failure(
        'validation_failed',
        'remoteId and pipelineId must identify the same shared pipeline.',
      ),
    };
  }
  const remoteId = action.remoteId ?? pipelineRemoteId;
  return remoteId
    ? { remoteId }
    : {
        response: failure(
          'validation_failed',
          'Provide remoteId or a shared pipelineId for this server.',
        ),
      };
}

function sharedPipelineId(remoteId: string): string {
  return `shared:${CANOPY_CLOUD_SERVER_ID}:${remoteId}`;
}

function materializeSharedPipeline(detail: SharedPipelineDetail): PipelineData {
  const content = parsePipelineText(detail.rawPipeline);
  const normalized = normalizePipeline(content);
  return {
    info: {
      id: sharedPipelineId(detail.id),
      remoteId: detail.id,
      serverId: CANOPY_CLOUD_SERVER_ID,
      serverName: CANOPY_CLOUD_DISPLAY_NAME,
      name: detail.name,
      description: detail.description,
      icon: detail.icon ?? '',
      filename: '',
      createdAt: detail.createdAt,
      updatedAt: detail.updatedAt,
      triggerTypes: detail.triggerTypes,
      scopes: normalized.scope,
      source: 'shared',
      readonly: !detail.canUpdate,
      canUpdate: detail.canUpdate,
      canDelete: detail.canDelete,
      shareScope: detail.shareScope,
      owner: detail.owner,
    },
    content,
  };
}

export async function loadAgentPipelineById(
  id: string,
  runtime: AgentResourceActionRuntime,
  cwd = runtime.cwd,
): Promise<PipelineData | null> {
  return (await loadAgentPipelineSnapshot(id, runtime, cwd))?.pipeline ?? null;
}

async function loadAgentPipelineSnapshot(
  id: string,
  runtime: AgentResourceActionRuntime,
  cwd = runtime.cwd,
): Promise<{ pipeline: PipelineData; checksum?: string } | null> {
  if (!id.startsWith('project--')) {
    try {
      const snapshot = await readDesktopPipelineSnapshot(
        id,
        definitionScope(runtime),
        PIPELINE_DEFINITION_AGENT_CALLER,
        { workspaceId: runtime.projectId, worktreeId: runtime.worktreeId },
      );
      return { pipeline: snapshot.data, checksum: snapshot.checksum };
    } catch (error) {
      if (
        isPipelineDefinitionNotFound(error) &&
        !id.startsWith('curated:') &&
        !id.startsWith('shared:')
      )
        return null;
      throw pipelineSourceFailure(error);
    }
  }
  const projects = await discoverProjectPipelines(cwd).catch(() => []);
  const info = projects.find((entry) => entry.id === id);
  if (info?.filePath && pipelineResourceContextEnabled()) {
    const { projectId } = await authorizeProjectPipelineRequest({
      id,
      cwd,
      filePath: info.filePath,
    });
    if (projectId !== runtime.projectId)
      throw new Error('Workflow unavailable (context-mismatch)');
  }
  return info?.filePath
    ? {
        pipeline: {
          info,
          content: await loadProjectPipelineWithinBounds(cwd, info.filePath),
        },
      }
    : null;
}

export async function loadAgentGlobalPipelineById(
  id: string,
  executionContext: string,
): Promise<PipelineData | null> {
  if (id.startsWith('curated:')) {
    const { getManagedCuratedPipeline } =
      await import('../pipelines/curated-pipeline-catalog');
    return getManagedCuratedPipeline(id);
  }
  const remoteId = id.startsWith('shared:')
    ? sharedPipelineRemoteId(id)
    : undefined;
  if (remoteId) {
    await assertPipelinesCapability();
    const detail = await getSharedPipelineForExecutionContext(remoteId);
    if (pipelineResourceContextEnabled())
      await assertPipelineContext(
        { owner: detail.owner },
        undefined,
        executionContext,
      );
    return materializeSharedPipeline(detail);
  }
  if (id.startsWith('project--')) return null;
  const stored = pipelineStore.getPipeline(id);
  if (!stored.success || !stored.data || stored.data.info.source === 'project')
    return null;
  if (pipelineResourceContextEnabled())
    await assertPipelineContext(
      await readStoredPipelineContext(id, executionContext),
      undefined,
      executionContext,
    );
  return stored.data;
}

async function readMutationYaml(
  action: { rawYaml?: string; yamlFilePath?: string },
  runtime: AgentResourceActionRuntime,
): Promise<string | null> {
  if (action.rawYaml !== undefined && action.yamlFilePath !== undefined) {
    throw new Error('Provide rawYaml or yamlFilePath, not both.');
  }
  if (action.rawYaml !== undefined) return action.rawYaml;
  if (!action.yamlFilePath) return null;
  const resolved = path.resolve(runtime.cwd, action.yamlFilePath);
  if (!isPathInside(runtime.cwd, resolved))
    throw new Error('yamlFilePath must be inside the current project.');
  const [canonicalWorkspace, canonicalTarget] = await Promise.all([
    realpath(runtime.cwd),
    realpath(resolved),
  ]);
  if (!isPathInside(canonicalWorkspace, canonicalTarget)) {
    throw new Error('yamlFilePath must be inside the current project.');
  }
  return readFile(canonicalTarget, 'utf8');
}

function pipelineSaveData(
  content: Pipeline,
  overrides: { name?: string; description?: string; icon?: string },
): { name: string; description: string; icon: string; content: Pipeline } {
  const next = { ...content };
  delete next.readonly;
  if (overrides.name !== undefined) next.name = overrides.name;
  if (overrides.description !== undefined)
    next.description = overrides.description;
  if (overrides.icon !== undefined) next.icon = overrides.icon;
  normalizePipeline(next);
  return {
    name: next.name,
    description: next.description ?? '',
    icon: next.icon ?? '',
    content: next,
  };
}

export async function pipelineReceipt(
  operation: string,
  pipeline: PipelineData,
  runtime: AgentResourceActionRuntime,
): Promise<ReturnType<typeof buildPipelineArtifactReceipt>> {
  const disabledPipelineIds: string[] = await readPreferencesFile()
    .then((preferences) => preferences.disabledPipelineIds)
    .catch((): string[] => []);
  const content = pipeline.content;
  const normalized = normalizePipeline(content);
  const remoteId = pipeline.info.remoteId;
  if (pipeline.info.source === 'shared' && !remoteId) {
    throw new Error('A shared pipeline receipt requires a remote id.');
  }
  return buildPipelineArtifactReceipt({
    operation,
    source: pipeline.info.source,
    ...(pipeline.info.source === 'user'
      ? {
          shareTarget: {
            kind: 'pipeline' as const,
            source: 'stored' as const,
            pipelineId: pipeline.info.id,
          },
        }
      : pipeline.info.source === 'project' && pipeline.info.filePath
        ? {
            shareTarget: {
              kind: 'pipeline' as const,
              source: 'project' as const,
              pipelineId: pipeline.info.id,
              projectId: runtime.projectId,
              worktreeId: runtime.worktreeId,
              relativePath: path
                .relative(runtime.cwd, pipeline.info.filePath)
                .split(path.sep)
                .join('/'),
              ...(runtime.repoId ? { repoId: runtime.repoId } : {}),
            },
          }
        : {}),
    ...(pipeline.info.source === 'shared'
      ? { sharedRemoteId: remoteId }
      : { localId: pipeline.info.id }),
    name: content.name,
    ...(content.description ? { description: content.description } : {}),
    enabled: !disabledPipelineIds.includes(pipeline.info.id),
    scopes: normalized.scope,
    runModes: portablePipelineTriggerTypes(getTriggerTypes(content.on)),
    jobCount: Object.keys(content.jobs).length,
    stepCount: Object.values(content.jobs).reduce(
      (count, job) => count + job.steps.length,
      0,
    ),
    navigationTarget: {
      kind: 'pipeline_editor',
      pipelineId: pipeline.info.id,
      source: pipeline.info.source,
      ...(pipeline.info.source === 'project'
        ? {
            projectId: runtime.projectId,
            worktreeId: runtime.worktreeId,
            ...(runtime.repoId ? { repoId: runtime.repoId } : {}),
          }
        : {}),
      ...(remoteId ? { sharedRemoteId: remoteId } : {}),
    },
  });
}

const WORKFLOW_SCHEDULES_PAUSED_MESSAGE =
  "This workflow's timed schedules are paused until you approve the change on its page.";

async function mayBePackageInstalled(pipelineId: string): Promise<boolean> {
  try {
    if (
      (await pipelinePackageInstallState(getDataDir(), pipelineId)) !==
      'not_installed'
    )
      return true;
    const { automationPackageInstallState } =
      await import('../automations/service');
    return (
      (await automationPackageInstallState(pipelineId)) !== 'not_installed'
    );
  } catch {
    return true;
  }
}

async function workflowSchedulesNeedApprovalWarning(
  pipelineId: string,
  content: Pipeline,
): Promise<boolean> {
  const triggerTypes = getTriggerTypes(content.on);
  if (!isWorkflowOnlyTriggerTypes(triggerTypes)) return false;
  try {
    const { hasEnabledSchedulesForUserPipeline } =
      await import('../automations/service');
    return await hasEnabledSchedulesForUserPipeline(pipelineId, triggerTypes);
  } catch {
    return true;
  }
}

async function pipelineAction(
  action: AgentResourceAction,
  runtime: AgentResourceActionRuntime,
): Promise<AppAdvisorActionResponse | null> {
  switch (action.type) {
    case 'pipeline.create': {
      return withAgentPipelineTelemetry(
        { action: 'create', source: 'user' },
        async () => {
          const raw = await readMutationYaml(action, runtime);
          if (!raw)
            return failure(
              'validation_failed',
              'Provide rawYaml or yamlFilePath.',
            );
          const content = parsePipelineText(raw);
          const policyError = validateAgentPipelineMutationPolicy(content);
          if (policyError) return failure('validation_failed', policyError);
          const owner = await agentPipelineOwnerContext(runtime);
          if ('refusal' in owner)
            return failure('validation_failed', owner.refusal);
          const ownerError = await validatePipelineOwnerTargetsOnSave(
            content,
            owner.owner,
          );
          if (ownerError) return failure('validation_failed', ownerError);
          const saveData = pipelineSaveData(content, action);
          const saved = await saveUserPipeline(
            saveData,
            PIPELINE_DEFINITION_AGENT_CALLER,
            await agentPipelineMarker(runtime, owner.owner),
          );
          if (!saved.success || !saved.data) {
            const message = saved.error ?? 'Failed to create pipeline.';
            return saved.markerRefused || saved.revisionRefused
              ? failure('stale_content_hash', message)
              : ipcFailure(message);
          }
          const pipeline: PipelineData = {
            info: saved.data,
            content: saveData.content,
          };
          return withAgentArtifacts(ok({ pipeline: saved.data }), [
            await pipelineReceipt(action.type, pipeline, runtime),
          ]);
        },
      );
    }
    case 'pipeline.update': {
      return withAgentPipelineTelemetry(
        { action: 'update', source: 'user' },
        async () => {
          const current = await loadAgentPipelineById(
            action.pipelineId,
            runtime,
          );
          if (!current)
            return failure(
              'not_found',
              `Pipeline ${action.pipelineId} was not found.`,
            );
          if (current.info.source !== 'user')
            return failure(
              'read_only_source',
              `${current.info.source} pipelines are read-only.`,
            );
          const raw = await readMutationYaml(action, runtime);
          const content =
            raw !== null ? parsePipelineText(raw) : current.content;
          if (raw !== null) {
            const policyError = validateAgentPipelineMutationPolicy(content, {
              baseline: (await mayBePackageInstalled(action.pipelineId))
                ? undefined
                : current.content,
            });
            if (policyError) return failure('validation_failed', policyError);
          }
          const ownerError = await validatePipelineOwnerTargetsOnSave(
            content,
            await getUserPipelineOwner(action.pipelineId),
          );
          if (ownerError) return failure('validation_failed', ownerError);
          const saveData = pipelineSaveData(content, action);
          const saved = await saveUserPipeline(
            {
              ...saveData,
              id: action.pipelineId,
              expectedRevision: current.info.revision ?? 0,
            },
            PIPELINE_DEFINITION_AGENT_CALLER,
            await agentPipelineMarker(runtime),
          );
          if (!saved.success || !saved.data) {
            const message = saved.error ?? 'Failed to update pipeline.';
            return saved.markerRefused || saved.revisionRefused
              ? failure('stale_content_hash', message)
              : ipcFailure(message);
          }
          const pipeline: PipelineData = {
            info: saved.data,
            content: saveData.content,
          };
          const schedulesApprovalRequired =
            await workflowSchedulesNeedApprovalWarning(
              action.pipelineId,
              saveData.content,
            );
          return withAgentArtifacts(
            ok({
              pipeline: saved.data,
              ...(schedulesApprovalRequired
                ? {
                    schedulesApprovalRequired: true,
                    message: WORKFLOW_SCHEDULES_PAUSED_MESSAGE,
                  }
                : {}),
            }),
            [await pipelineReceipt(action.type, pipeline, runtime)],
          );
        },
      );
    }
    case 'pipeline.delete': {
      return withAgentPipelineTelemetry(
        { action: 'delete', source: 'user', hasPipelineId: true },
        async () => {
          const current = await loadAgentPipelineById(
            action.pipelineId,
            runtime,
          );
          if (!current)
            return failure(
              'not_found',
              `Pipeline ${action.pipelineId} was not found.`,
            );
          if (current.info.source !== 'user')
            return failure(
              'read_only_source',
              `${current.info.source} pipelines are read-only.`,
            );
          const deleted = await deleteUserPipeline(
            action.pipelineId,
            current.info.revision ?? 0,
            PIPELINE_DEFINITION_AGENT_CALLER,
          );
          return deleted.success
            ? ok({ pipelineId: action.pipelineId, deleted: true })
            : ipcFailure(deleted.error ?? 'Failed to delete pipeline.');
        },
      );
    }
    case 'pipeline.duplicate': {
      return withAgentPipelineTelemetry(
        { action: 'duplicate', source: 'unknown', hasPipelineId: true },
        async () => {
          const snapshot = await loadAgentPipelineSnapshot(
            action.pipelineId,
            runtime,
          );
          if (!snapshot)
            return failure(
              'not_found',
              `Pipeline ${action.pipelineId} was not found.`,
            );
          const current = snapshot.pipeline;
          const duplicateContent = {
            ...current.content,
            name: `${current.content.name} (Copy)`,
          };
          const policyError =
            validateAgentPipelineMutationPolicy(duplicateContent);
          if (policyError) return failure('validation_failed', policyError);
          const owner = await agentPipelineOwnerContext(runtime);
          if ('refusal' in owner)
            return failure('validation_failed', owner.refusal);
          const ownerError = await validatePipelineOwnerTargetsOnSave(
            duplicateContent,
            owner.owner,
          );
          if (ownerError) return failure('validation_failed', ownerError);
          const saveData = pipelineSaveData(duplicateContent, {});
          const marker = await agentPipelineMarker(
            runtime,
            owner.owner,
            current.info.source === 'user'
              ? await copiedWorkflow(action.pipelineId)
              : undefined,
          );
          const saved =
            current.info.source === 'project'
              ? await saveAgentProjectCopy(
                  current.info,
                  runtime,
                  saveData,
                  marker,
                )
              : await duplicatePipelineDefinition(
                  action.pipelineId,
                  {
                    scope: definitionScope(runtime),
                    name: saveData.name,
                    ...(snapshot.checksum === undefined
                      ? {}
                      : { expectedChecksum: snapshot.checksum }),
                  },
                  PIPELINE_DEFINITION_AGENT_CALLER,
                  marker,
                );
          if (!saved.success || !saved.data) {
            const message = saved.error ?? 'Failed to duplicate pipeline.';
            return saved.markerRefused || saved.revisionRefused
              ? failure('stale_content_hash', message)
              : ipcFailure(message);
          }
          const pipeline: PipelineData = {
            info: saved.data,
            content: saveData.content,
          };
          return withAgentArtifacts(
            ok({ pipeline: saved.data, duplicatedFrom: action.pipelineId }),
            [await pipelineReceipt(action.type, pipeline, runtime)],
          );
        },
      );
    }
    case 'pipeline.share': {
      return withAgentPipelineTelemetry(
        {
          action: 'shared_create',
          source: 'shared',
          hasPipelineId: true,
          shareScope: action.shareScope,
        },
        async () => {
          const shareOrganization =
            await resolveActionShareOrganization(action);
          if (!shareOrganization.ok) return shareOrganization.response;
          await assertPipelinesCapability();
          const current = await loadAgentPipelineById(
            action.pipelineId,
            runtime,
          );
          if (!current)
            return failure(
              'not_found',
              `Pipeline ${action.pipelineId} was not found.`,
            );
          if (current.info.source === 'shared') {
            return failure(
              'validation_failed',
              'This pipeline is already shared. Use pipeline.update_shared for shared pipelines.',
            );
          }
          const policyError = validateAgentPipelineMutationPolicy(
            current.content,
            { shared: true },
          );
          if (policyError) return failure('validation_failed', policyError);
          const rawPipeline = yaml.dump(
            { pipeline: current.content },
            { lineWidth: 120, noRefs: true },
          );
          const shareRequest = {
            rawPipeline,
            shareScope: action.shareScope,
            teamId: action.teamId,
            organizationId: shareOrganization.organizationId,
          };
          const shared = await (pipelineResourceContextEnabled()
            ? createSharedPipeline({
                ...shareRequest,
                sourcePipeline:
                  current.info.source === 'project' && current.info.filePath
                    ? {
                        kind: 'project',
                        projectId: runtime.projectId,
                        worktreeId: runtime.worktreeId,
                        repoId: runtime.repoId,
                        pipelineFilePath: current.info.filePath,
                      }
                    : { kind: 'stored', id: action.pipelineId },
              })
            : createSharedPipeline(shareRequest));
          const loaded = materializeSharedPipeline(shared);
          return withAgentArtifacts(
            ok({ pipeline: shared, localDeleted: false }),
            [await pipelineReceipt(action.type, loaded, runtime)],
          );
        },
      );
    }
    case 'pipeline.update_shared': {
      return withAgentPipelineTelemetry(
        {
          action: 'shared_update',
          source: 'shared',
          hasPipelineId: true,
        },
        async () => {
          await assertPipelinesCapability();
          const target = resolveSharedPipelineMutationTarget(action);
          if ('response' in target) return target.response;
          const { remoteId } = target;
          const current = await getSharedPipeline(remoteId);
          if (!current.canUpdate)
            return failure(
              'authorization_conflict',
              'You do not have permission to update this shared pipeline.',
            );
          const raw = action.rawYaml ?? current.rawPipeline;
          const parsed = parsePipelineText(raw);
          if (action.rawYaml !== undefined) {
            const policyError = validateAgentPipelineMutationPolicy(parsed, {
              shared: true,
            });
            if (policyError) return failure('validation_failed', policyError);
          }
          const content = pipelineSaveData(parsed, action).content;
          const hasAffectedAutomations = await getSharedPipelineSaveImpact(
            remoteId,
          )
            .then((impact) => impact.automations.length > 0)
            .catch(() => true);
          const shared = await updateSharedPipelinePreservingPackage(
            remoteId,
            yaml.dump({ pipeline: content }, { lineWidth: 120, noRefs: true }),
            current,
          );
          const loaded = materializeSharedPipeline(shared);
          return withAgentArtifacts(
            ok({
              pipeline: shared,
              ...(hasAffectedAutomations
                ? {
                    message:
                      'People using this pipeline in their schedules will need to approve your changes before they run again.',
                  }
                : {}),
            }),
            [await pipelineReceipt(action.type, loaded, runtime)],
          );
        },
      );
    }
    case 'pipeline.delete_shared': {
      return withAgentPipelineTelemetry(
        {
          action: 'shared_delete',
          source: 'shared',
          hasPipelineId: true,
        },
        async () => {
          await assertPipelinesCapability();
          const target = resolveSharedPipelineMutationTarget(action);
          if ('response' in target) return target.response;
          const { remoteId } = target;
          const current = await getSharedPipeline(remoteId);
          if (!current.canDelete)
            return failure(
              'authorization_conflict',
              'You do not have permission to delete this shared pipeline.',
            );
          await deleteSharedPipeline(remoteId);
          return ok({ remoteId, deleted: true });
        },
      );
    }
    case 'pipeline.set_enabled': {
      return withAgentPipelineTelemetry(
        { action: 'update', source: 'unknown', hasPipelineId: true },
        async () => {
          const current = await loadAgentPipelineById(
            action.pipelineId,
            runtime,
          );
          if (!current)
            return failure(
              'not_found',
              `Pipeline ${action.pipelineId} was not found.`,
            );
          await setPipelineDefinitionEnabled(
            current.info.id,
            action.enabled,
            PIPELINE_DEFINITION_AGENT_CALLER,
          );
          return withAgentArtifacts(
            ok({ pipelineId: current.info.id, enabled: action.enabled }),
            [await pipelineReceipt(action.type, current, runtime)],
          );
        },
      );
    }
    default:
      return null;
  }
}

function automationSchedule(activity: ScheduledActivity): string {
  return activity.schedule.kind === 'cron'
    ? `cron ${activity.schedule.expression} (${activity.schedule.timezone})`
    : `once ${activity.schedule.runAt} (${activity.schedule.timezone})`;
}

function automationTarget(activity: ScheduledActivity): string {
  const action = activity.action;
  switch (action.type) {
    case 'app_advisor_prompt':
      return action.botId === undefined || action.botId === APP_ADVISOR_BOT_ID
        ? ORCHESTRATOR_LABEL
        : `Bot ${action.botId}`;
    case 'standalone_prompt':
      return `cowork project ${action.chatProjectId}`;
    case 'worktree_prompt':
      return `project ${action.workspaceId}`;
    case 'worktree_session_prompt':
      return `chat ${action.workspaceId}/${action.worktreeId}/${action.chatId}`;
    case 'worktree_pipeline':
      return pipelineAutomationTargetSummary(action);
    case 'pipeline_execution_resume':
      return `pipeline execution ${action.executionId}`;
  }
}

function hasAutomationTerminalInterfaceMode(
  action: ScheduledActivity['action'],
): boolean {
  return (
    action.type === 'worktree_prompt' &&
    action.interfaceMode !== undefined &&
    action.interfaceMode !== 'canopy'
  );
}

function automationInterfaceModeFailure(): AppAdvisorActionResponse {
  return failure(
    'validation_failed',
    'Claude terminal chat mode cannot be configured for schedules while it is unavailable.',
  );
}

function appAdvisorAccessFailure(
  decision: AppAdvisorAccessDecision,
): AppAdvisorActionResponse | null {
  if (decision.allowed) return null;
  return failure(
    ADVISOR_ACCESS_DISABLED,
    decision.reason === 'owner_unknown'
      ? `The project owner could not be confirmed, so ${advisorAccessLabel()} is unavailable for agents in this project.`
      : advisorAccessDisabledMessage(),
  );
}

function hiddenAutomationNotFound(id: string): AppAdvisorActionResponse {
  return failure('not_found', `Activity ${id} was not found.`);
}

const AUTOMATION_OWNER_UNKNOWN_MESSAGE =
  'The project owner could not be confirmed, so schedule access is unavailable for agents in this project.';

function automationOwnerUnavailable(): AppAdvisorActionResponse {
  return failure('owner_context_unavailable', AUTOMATION_OWNER_UNKNOWN_MESSAGE);
}

function automationOwnerContext(
  owner: ResolvedProjectOwner,
): WorkspaceContext | undefined {
  if (owner.kind === 'personal') return { kind: 'personal' };
  if (owner.kind === 'organization') {
    return { kind: 'organization', organizationId: owner.organizationId };
  }
  return undefined;
}

function automationOwnerDecisionFailure(
  decision: SameOwnerDecision,
  activityId?: string,
): AppAdvisorActionResponse | null {
  if (decision.kind === 'allowed') return null;
  if (decision.kind === 'hidden') {
    return activityId !== undefined
      ? hiddenAutomationNotFound(activityId)
      : failure('not_found', 'Project not found.');
  }
  return automationOwnerUnavailable();
}

function isAppAdvisorAutomation(activity: ScheduledActivity): boolean {
  return (
    agentPolicyAction(activity).type === 'app_advisor_prompt' ||
    ownsOrchestratorPromptPipeline(activity) ||
    targetsAgentHiddenPipeline(activity)
  );
}

function hideAppAdvisorAutomations(
  state: AutomationsListResponse,
): AutomationsListResponse {
  const advisorIds = new Set(
    state.activities
      .filter(isAppAdvisorAutomation)
      .map((activity) => activity.id),
  );
  return {
    ...state,
    activities: state.activities.filter(
      (activity) => !advisorIds.has(activity.id),
    ),
    recentRuns: state.recentRuns.filter(
      (run) => !advisorIds.has(run.activityId),
    ),
  };
}

function automationReceipt(
  operation: string,
  activity: ScheduledActivity,
  running: boolean,
  changedFields?: AgentArtifactChangedField[],
): ReturnType<typeof buildAutomationArtifactReceipt> {
  return buildAutomationArtifactReceipt({
    operation,
    ...(changedFields?.length ? { changedFields } : {}),
    activityId: activity.id,
    name: activity.name,
    enabled: activity.enabled,
    running,
    schedule: automationSchedule(activity),
    ...(activity.nextRunAt ? { nextRunAt: activity.nextRunAt } : {}),
    actionKind: activity.action.type,
    targetSummary: automationTarget(activity),
    ifCommandConfigured: Boolean(activity.ifCommand?.trim()),
    navigationTarget: { kind: 'automation_editor', activityId: activity.id },
  });
}

async function automationAction(
  action: AgentResourceAction,
  runtime: AgentResourceActionRuntime,
  removedStandIns?: readonly ScheduledActivity[],
): Promise<AppAdvisorActionResponse | null> {
  if (!action.type.startsWith('automation.')) return null;
  const listContext =
    action.type === 'automation.list' && resourceContextEnabled()
      ? await resourceContextSnapshot()
      : undefined;
  const canonicalizeAutomationAction = async (
    incoming: AutomationAction,
    sessionUpdate = false,
  ): Promise<AutomationAction> => {
    const discoveryCaller: ProjectDiscoveryCaller =
      runtime.projectId === APP_ADVISOR_PROJECT_ID
        ? { kind: 'app_advisor', chatId: runtime.chatId }
        : {
            kind: 'project_agent',
            projectId: runtime.projectId,
            worktreeId: runtime.worktreeId,
            chatId: runtime.chatId,
          };
    switch (incoming.type) {
      case 'worktree_prompt':
        return canonicalWorktreeFields(
          incoming,
          [
            ['baseWorktreeId', 'workspaceId'],
            ['existingWorktreeId', 'workspaceId'],
          ],
          discoveryCaller,
        );
      case 'worktree_pipeline': {
        if (incoming.target?.kind === 'global') return incoming;
        const withCanonicalBase = await canonicalWorktreeFields(
          incoming,
          [['baseWorktreeId', 'workspaceId']],
          discoveryCaller,
        );
        if (
          withCanonicalBase.target?.kind !== 'task' ||
          typeof withCanonicalBase.workspaceId !== 'string'
        ) {
          return withCanonicalBase;
        }
        return {
          ...withCanonicalBase,
          target: {
            ...withCanonicalBase.target,
            taskId: await canonicalProjectTaskId(
              withCanonicalBase.workspaceId,
              withCanonicalBase.target.taskId,
              discoveryCaller,
            ),
          },
        };
      }
      case 'worktree_session_prompt':
        return sessionUpdate
          ? canonicalWorktreeFields(
              incoming,
              [['worktreeId', 'workspaceId']],
              discoveryCaller,
            )
          : incoming;
      default:
        return incoming;
    }
  };
  const caller = {
    projectId: runtime.projectId,
    worktreeId: runtime.worktreeId,
  };
  const resolveCallerOwner = async (): Promise<ResolvedProjectOwner> => {
    const resolved = await resolveProjectSavedOwner(caller);
    const pinned = runtime.pinnedCallerOwner;
    if (!pinned) return resolved;
    const resolvedContext = automationOwnerContext(resolved);
    return resolvedContext !== undefined &&
      serializeWorkspaceContext(resolvedContext) ===
        serializeWorkspaceContext(pinned)
      ? resolved
      : { kind: 'unknown' };
  };
  const callerOwner = await resolveCallerOwner();
  if (runtime.pinnedCallerOwner && callerOwner.kind === 'unknown')
    return automationOwnerUnavailable();
  const advisorAccess = await decideAppAdvisorAccessForCaller(
    caller,
    callerOwner,
  );
  const deniedAdvisorAccess = appAdvisorAccessFailure(advisorAccess);
  const callerContext = automationOwnerContext(callerOwner);

  const {
    automationActionWithCurrentWorktreeReferences,
    getAutomationsService,
  } = await import('../automations/service');
  const service = getAutomationsService();
  const snapshot = (): ReturnType<typeof service.list> =>
    callerContext ? service.listForContext(callerContext) : service.list();
  const find = async (id: string): Promise<ScheduledActivity | undefined> =>
    (await snapshot()).activities.find((activity) => activity.id === id);
  interface OwnerView {
    callerOwner: ResolvedProjectOwner;
    decideTarget: (target: ProjectOwnerTarget) => Promise<SameOwnerDecision>;
    advisorFailure: () => Promise<AppAdvisorActionResponse | null>;
  }
  const ownerDecisionCache = new Map<string, Promise<SameOwnerDecision>>();
  const initialView: OwnerView = {
    callerOwner,
    decideTarget: (target) => {
      const key = JSON.stringify([target.projectId, target.worktreeId]);
      const cached = ownerDecisionCache.get(key);
      if (cached) return cached;
      const decision = decideSameOwnerAccess(callerOwner, target);
      ownerDecisionCache.set(key, decision);
      return decision;
    },
    advisorFailure: () => Promise.resolve(deniedAdvisorAccess),
  };
  const freshOwnerView = async (): Promise<OwnerView> => {
    const freshCallerOwner = await resolveCallerOwner();
    return {
      callerOwner: freshCallerOwner,
      decideTarget: (target) => decideSameOwnerAccess(freshCallerOwner, target),
      advisorFailure: async () =>
        appAdvisorAccessFailure(
          await decideAppAdvisorAccessForCaller(caller, freshCallerOwner),
        ),
    };
  };
  const globalOwnerOf = (activity: ScheduledActivity): string =>
    activity.executionContext ?? 'personal';
  const decideOwnerForAction = (
    automationAction: ScheduledActivity['action'],
    view: OwnerView = initialView,
    globalOwner?: string,
  ): Promise<SameOwnerDecision> => {
    if (automationAction.type === 'app_advisor_prompt') {
      return Promise.resolve({ kind: 'allowed' });
    }
    if (view.callerOwner.kind === 'none') {
      return Promise.resolve({ kind: 'allowed' });
    }
    const target = resolveAutomationTargetProject(automationAction);
    if (target.kind === 'global') {
      const callerOwnerContext = automationOwnerContext(view.callerOwner);
      return Promise.resolve(
        callerOwnerContext !== undefined &&
          globalOwner === serializeWorkspaceContext(callerOwnerContext)
          ? { kind: 'allowed' }
          : { kind: 'hidden' },
      );
    }
    if (target.kind !== 'project') {
      return Promise.resolve({ kind: 'hidden' });
    }
    return view.decideTarget({
      projectId: target.projectId,
      ...(target.worktreeId ? { worktreeId: target.worktreeId } : {}),
    });
  };
  const currentActivityFailure = async (
    current: ScheduledActivity,
    operation: 'update' | 'disable' | 'delete' | 'run_now',
    view: OwnerView = initialView,
  ): Promise<AppAdvisorActionResponse | null> => {
    if (isAppAdvisorAutomation(current)) {
      const advisorFailure = await view.advisorFailure();
      if (!advisorFailure) return null;
      if (operation === 'delete') {
        return failure('not_found', 'Activity not found.');
      }
      if (operation === 'disable') {
        return hiddenAutomationNotFound(current.id);
      }
      return advisorFailure;
    }
    if (view.callerOwner.kind === 'unknown') {
      return automationOwnerUnavailable();
    }
    const decision = await decideOwnerForAction(
      current.action,
      view,
      globalOwnerOf(current),
    );
    if (operation === 'delete' && decision.kind === 'hidden') {
      return failure('not_found', 'Activity not found.');
    }
    return automationOwnerDecisionFailure(
      decision,
      operation === 'delete' ? undefined : current.id,
    );
  };
  const agentChange = (): boolean => !runtime.scheduleChange?.hostFollowUp;
  const strictRequest = (): boolean =>
    isBotsExperimentEnabled() && agentChange();
  const readSnapshot = (
    activity: ScheduledActivity,
  ): ScheduleApprovalConfiguration | undefined =>
    agentChange() ? scheduleApprovalConfiguration(activity) : undefined;
  const changedSince = (
    read: ScheduleApprovalConfiguration | undefined,
    fresh: ScheduledActivity,
  ): AppAdvisorActionResponse | undefined =>
    staleScheduleApproval(
      read,
      fresh,
      automationActionWithCurrentWorktreeReferences,
    );
  const queuedRefusal = async (checks: {
    access: (view: OwnerView) => Promise<AppAdvisorActionResponse | null>;
    stale?: () => AppAdvisorActionResponse | undefined;
    others?: (view: OwnerView) => Promise<AppAdvisorActionResponse | null>;
  }): Promise<AppAdvisorActionResponse | undefined> => {
    const view = await freshOwnerView();
    return (
      (await checks.access(view)) ??
      checks.stale?.() ??
      (await checks.others?.(view)) ??
      (agentChange() ? stoppedRefusal(runtime) : undefined)
    );
  };
  const currentPolicyFailure = (
    current: ScheduledActivity,
    operation:
      | 'disable'
      | 'run_now'
      | {
          action: AgentAutomationPolicyAction;
          patch: Extract<
            AgentResourceAction,
            { type: 'automation.update' }
          >['patch'];
        },
  ): AppAdvisorActionResponse | null => {
    if (operation === 'run_now') {
      if (current.ifCommand?.trim()) {
        return failure(
          'validation_failed',
          AGENT_AUTOMATION_IF_COMMAND_POLICY_ERROR,
        );
      }
      const policyError = validateAgentAutomationRunPolicy(current.action);
      return policyError ? failure('validation_failed', policyError) : null;
    }
    const policyError = validateAgentAutomationUpdatePolicy(
      operation === 'disable' ? agentPolicyAction(current) : operation.action,
      operation === 'disable' ? { enabled: false } : operation.patch,
      current.ifCommand,
      Boolean(current.agentScheduledSend),
    );
    return policyError ? failure('validation_failed', policyError) : null;
  };
  const hiddenPipelineTargetFailure = async (
    target: ScheduledActivity['action'],
  ): Promise<AppAdvisorActionResponse | null> => {
    const pipelineId = scheduledUserPipelineId({ action: target });
    return pipelineId !== undefined &&
      (await isOwnedPipelineHiddenFromAgent(pipelineId, caller))
      ? failure('not_found', `Pipeline ${pipelineId} was not found.`)
      : null;
  };
  const ownerWorkflowRestriction = async (
    target: AutomationAction,
  ): Promise<AgentWorkflowRestriction | undefined> => {
    if (
      possibleStoredSchedulePipelineId({ action: target }) !== undefined &&
      !isPipelineLocalMetadataReadable()
    )
      return 'unreadable';
    const pipelineId = scheduledUserPipelineId({ action: target });
    if (pipelineId === undefined) return undefined;
    const ownerId = userPipelineMetadata(pipelineId).ownerAutomationId;
    if (ownerId === undefined) return undefined;
    const owner = await service.findActivityForBackgroundAuthorization(ownerId);
    if (!owner || ownedPipelineId(owner) !== pipelineId) return undefined;
    const prompt = agentPolicyAction(owner);
    if (prompt.type !== 'worktree_pipeline')
      return hasAutomationFullAccess(prompt) ? 'full-access' : undefined;
    const stored = pipelineStore.getStoredPipelineBySource('user', pipelineId);
    return stored.success && stored.data?.rawContent
      ? ownedWorkflowRestriction(stored.data.rawContent)
      : 'unreadable';
  };
  const fullAccessWorkflowFailure = async (
    target: AutomationAction,
  ): Promise<AppAdvisorActionResponse | null> => {
    const restriction = await ownerWorkflowRestriction(target);
    return restriction
      ? failure('validation_failed', agentWorkflowRestrictionError(restriction))
      : null;
  };
  const sharedWorkflowDeleteFailure = async (
    current: ScheduledActivity,
  ): Promise<AppAdvisorActionResponse | null> => {
    if (
      possibleStoredSchedulePipelineId(current) !== undefined &&
      !isPipelineLocalMetadataReadable()
    )
      return failure(
        'validation_failed',
        agentWorkflowRestrictionError('unreadable'),
      );
    const pipelineId = ownedPipelineId(current);
    if (
      pipelineId === undefined ||
      !(await ownerWorkflowRestriction(current.action))
    )
      return null;
    const activities = await service.allActivities();
    const owner = activities.find(({ id }) => id === current.id) ?? current;
    return isSharedByOtherSchedules(activities, owner, pipelineId) &&
      !installSuccessor(activities, owner, pipelineId)
      ? failure(
          'validation_failed',
          AGENT_AUTOMATION_SHARED_WORKFLOW_DELETE_POLICY_ERROR,
        )
      : null;
  };
  const updatePolicyAction = async (
    current: ScheduledActivity,
  ): Promise<AgentAutomationPolicyAction> => {
    const projected = agentPolicyAction(current);
    return (await ownerWorkflowRestriction(projected)) ?? projected;
  };
  const disable = (
    id: string,
    authorize: (fresh: ScheduledActivity) => Promise<boolean>,
  ): ReturnType<typeof service.update> =>
    service.update({ id, enabled: false }, authorize, callerContext, {
      provenance: workflowAuthorForAgentChat(authorChatForRuntime(runtime)),
    });
  const patchTargetFailure = async (
    current: ScheduledActivity,
    patch: Extract<AgentResourceAction, { type: 'automation.update' }>['patch'],
    view: OwnerView = initialView,
  ): Promise<AppAdvisorActionResponse | null> => {
    if (!patch.action) return null;
    if (patch.action.type === 'app_advisor_prompt') {
      const advisorFailure = await view.advisorFailure();
      if (advisorFailure) return advisorFailure;
    }
    const hiddenFailure = await hiddenPipelineTargetFailure(patch.action);
    if (hiddenFailure) return hiddenFailure;
    return (
      automationOwnerDecisionFailure(
        await decideOwnerForAction(patch.action, view, globalOwnerOf(current)),
      ) ?? (await fullAccessWorkflowFailure(patch.action))
    );
  };
  const respondMutation = async (
    operation: string,
    response: Awaited<ReturnType<typeof service.update>>,
    receipt: boolean,
    before?: ScheduledActivity,
    appliedWithoutAsking?: RoutineChangeApplied,
  ): Promise<AppAdvisorActionResponse> => {
    if (!response.ok && response.error === BOT_SCHEDULE_LIMIT_ERROR.message)
      return { requestId: '', ok: false, error: BOT_SCHEDULE_LIMIT_ERROR };
    if (!response.ok) return ipcFailure(response.error);
    const responseActivity = response.activity;
    if (!responseActivity) return ok({ run: response.run });
    const state = await snapshot();
    const running = state.recentRuns.some(
      (run) =>
        run.activityId === responseActivity.id && run.status === 'running',
    );
    const success = ok({
      activity: agentVisibleActivity(responseActivity),
      ...(response.run ? { run: response.run } : {}),
      ...(appliedWithoutAsking ? { appliedWithoutAsking } : {}),
    });
    return receipt
      ? withAgentArtifacts(success, [
          automationReceipt(
            operation,
            responseActivity,
            running,
            before
              ? automationChangedFields(before, responseActivity)
              : undefined,
          ),
        ])
      : success;
  };
  switch (action.type) {
    case 'automation.list': {
      if (callerOwner.kind === 'unknown') return automationOwnerUnavailable();
      const listed = removedStandIns
        ? await service.listRecordsForContext(removedStandIns, callerContext)
        : await snapshot();
      const contextState =
        callerOwner.kind === 'none'
          ? await scopeAutomationsToSelectedContext(listed)
          : listed;
      const advisorState = deniedAdvisorAccess
        ? hideAppAdvisorAutomations(contextState)
        : contextState;
      let state = advisorState;
      if (callerOwner.kind !== 'none') {
        const visibleActivities: ScheduledActivity[] = [];
        const visibleActivityIds = new Set<string>();
        for (const activity of advisorState.activities) {
          const decision = await decideOwnerForAction(
            activity.action,
            initialView,
            globalOwnerOf(activity),
          );
          if (decision.kind === 'allowed') {
            visibleActivities.push(activity);
            visibleActivityIds.add(activity.id);
          }
        }
        state = {
          ...advisorState,
          activities: visibleActivities,
          recentRuns: advisorState.recentRuns.filter((run) =>
            visibleActivityIds.has(run.activityId),
          ),
        };
      }
      if (removedStandIns) {
        if (listContext !== undefined)
          await assertResourceContextSnapshot(listContext);
        return ok({
          activities: state.activities.map(agentVisibleActivity),
        });
      }
      const projected = filterAutomationTargets(
        await service.withWorkflowTargets(
          state,
          callerContext
            ? serializeWorkspaceContext(callerContext)
            : await captureBackgroundExecutionContext(),
        ),
        action.targetBotId,
      );
      if (listContext !== undefined)
        await assertResourceContextSnapshot(listContext);
      const made = await withScheduleMakers(
        projected,
        action.createdBy,
        runtime.authorChat ?? runtime,
        service,
        provenanceChatReadDecider(callerOwner),
      );
      const visible = made.activities.map(agentVisibleActivity);
      return ok(
        action.includeRuns === false
          ? { activities: visible }
          : { ...made, activities: visible },
      );
    }
    case 'automation.get': {
      const state = await snapshot();
      const activity = state.activities.find(
        (candidate) => candidate.id === action.id,
      );
      if (!activity) {
        return hiddenAutomationNotFound(action.id);
      }
      if (isAppAdvisorAutomation(activity) && deniedAdvisorAccess) {
        return hiddenAutomationNotFound(action.id);
      }
      if (callerOwner.kind === 'unknown') return automationOwnerUnavailable();
      const ownerFailure = automationOwnerDecisionFailure(
        await decideOwnerForAction(
          activity.action,
          initialView,
          globalOwnerOf(activity),
        ),
        action.id,
      );
      if (ownerFailure) return ownerFailure;
      const recentRuns = [];
      let cursor: string | undefined;
      do {
        const page = await service.listRuns(
          {
            activityId: action.id,
            limit: 200,
            ...(cursor ? { cursor } : {}),
          },
          callerContext,
        );
        recentRuns.push(...page.runs);
        cursor = page.nextCursor ?? undefined;
      } while (cursor);
      return withAgentArtifacts(
        ok({ activity: agentVisibleActivity(activity), recentRuns }),
        [
          buildCapabilityReferenceArtifactReceipt({
            operation: action.type,
            itemKind: 'automation',
            source: 'local',
            sourceId: activity.id,
            name: activity.name,
            sourceLabel: 'Local',
            state: 'installed',
            relation: 'found',
            navigationTarget: {
              kind: 'automation_editor',
              activityId: activity.id,
            },
          }),
        ],
      );
    }
    case 'automation.create': {
      const createInput = {
        ...action.input,
        action: await canonicalizeAutomationAction(action.input.action),
      };
      if (
        createInput.action.type === 'app_advisor_prompt' &&
        deniedAdvisorAccess
      ) {
        return deniedAdvisorAccess;
      }
      if (callerOwner.kind === 'unknown') return automationOwnerUnavailable();
      const hiddenFailure = await hiddenPipelineTargetFailure(
        action.input.action,
      );
      if (hiddenFailure) return hiddenFailure;
      let owner: string | undefined;
      if (isGlobalPipelineAutomationAction(createInput.action)) {
        const resolved = await agentPipelineOwnerContext(runtime);
        if ('refusal' in resolved)
          return failure('validation_failed', resolved.refusal);
        owner = resolved.owner;
      }
      const ownerFailure = automationOwnerDecisionFailure(
        await decideOwnerForAction(createInput.action, initialView, owner),
      );
      if (ownerFailure) return ownerFailure;
      const workflowFailure = await fullAccessWorkflowFailure(
        createInput.action,
      );
      if (workflowFailure) return workflowFailure;
      const policyError = validateAgentAutomationCreatePolicy(createInput);
      if (policyError) return failure('validation_failed', policyError);
      if (
        !isClaudeTuiChatsEnabled() &&
        hasAutomationTerminalInterfaceMode(createInput.action)
      ) {
        return automationInterfaceModeFailure();
      }
      if (strictRequest()) {
        const requestError = validateAutomationCreateRequest(action.input);
        if (requestError) return failure('validation_failed', requestError);
      }
      const undo: UndoRecord = { save: null };
      const createRefusal = await scheduleChangeRefusal(runtime, undo);
      if (createRefusal) return createRefusal;
      let guardRefusal: AppAdvisorActionResponse | undefined;
      const authorize = async (): Promise<boolean> => {
        guardRefusal = await queuedRefusal({
          access: async (view) => {
            const advisorFailure =
              createInput.action.type === 'app_advisor_prompt'
                ? await view.advisorFailure()
                : null;
            if (advisorFailure) return advisorFailure;
            return view.callerOwner.kind === 'unknown'
              ? automationOwnerUnavailable()
              : null;
          },
          others: async (view) =>
            (await hiddenPipelineTargetFailure(action.input.action)) ??
            automationOwnerDecisionFailure(
              await decideOwnerForAction(createInput.action, view, owner),
            ) ??
            (await fullAccessWorkflowFailure(createInput.action)),
        });
        return guardRefusal === undefined;
      };
      const { createAutomationForAgent } =
        await import('../automations/chat-automation-save');
      const response = await createAutomationForAgent(
        createInput,
        {
          authorize,
          ...(await scheduleWriteAuthor(runtime)),
          ...(owner === undefined ? {} : { owner }),
          botScheduleLimit: true,
        },
        service,
      );
      if (guardRefusal) return guardRefusal;
      const applied = await undo.save?.(null, response);
      return respondMutation(action.type, response, true, undefined, applied);
    }
    case 'automation.update': {
      const unsupportedPatchFields = Object.keys(action.patch).filter(
        (field) => !AGENT_SCHEDULE_PATCH_FIELDS.has(field),
      );
      if (strictRequest() && unsupportedPatchFields.length > 0)
        return failure(
          'validation_failed',
          `A schedule patch cannot set ${unsupportedPatchFields.join(', ')}.`,
        );
      const patch =
        action.patch.action === undefined
          ? action.patch
          : {
              ...action.patch,
              action: await canonicalizeAutomationAction(
                action.patch.action,
                true,
              ),
            };
      const current = await find(action.id);
      if (!current) return hiddenAutomationNotFound(action.id);
      const existingFailure = await currentActivityFailure(current, 'update');
      if (existingFailure) return existingFailure;
      const targetFailure = await patchTargetFailure(current, patch);
      if (targetFailure) return targetFailure;
      const currentAction = await updatePolicyAction(current);
      const refused = currentPolicyFailure(current, {
        action: currentAction,
        patch,
      });
      if (refused) return refused;
      if (
        patch.action &&
        !isClaudeTuiChatsEnabled() &&
        hasAutomationTerminalInterfaceMode(patch.action)
      ) {
        return automationInterfaceModeFailure();
      }
      if (strictRequest() && action.patch.schedule !== undefined) {
        const triggerError = validateAutomationTrigger(action.patch.schedule);
        if (triggerError) return failure('validation_failed', triggerError);
      }
      const readConfiguration = readSnapshot(current);
      const undo: UndoRecord = { save: null };
      const updateRefusal = await scheduleChangeRefusal(runtime, undo);
      if (updateRefusal) return updateRefusal;
      let guardRefusal: AppAdvisorActionResponse | undefined;
      const authorize = async (fresh: ScheduledActivity): Promise<boolean> => {
        guardRefusal = await queuedRefusal({
          access: (view) => currentActivityFailure(fresh, 'update', view),
          stale: () => changedSince(readConfiguration, fresh),
          others: async (view) =>
            (await patchTargetFailure(fresh, patch, view)) ??
            currentPolicyFailure(fresh, {
              action: await updatePolicyAction(fresh),
              patch,
            }) ??
            (patch.action &&
            !isClaudeTuiChatsEnabled() &&
            hasAutomationTerminalInterfaceMode(patch.action)
              ? automationInterfaceModeFailure()
              : null),
        });
        return guardRefusal === undefined;
      };
      const { updateAutomationForAgent } =
        await import('../automations/chat-automation-save');
      const response = isAgentAutomationPause(patch)
        ? await disable(action.id, authorize)
        : await updateAutomationForAgent(
            { ...patch, id: action.id },
            {
              authorize,
              ...(callerContext ? { callerContext } : {}),
              ...(await scheduleWriteAuthor(runtime)),
              botScheduleLimit: true,
              authorizeNative: async (native): Promise<boolean> => {
                if (native.type !== 'app_advisor_prompt') return true;
                guardRefusal = await queuedRefusal({
                  access: (view) => view.advisorFailure(),
                });
                return guardRefusal === undefined;
              },
            },
            service,
          );
      if (guardRefusal) return guardRefusal;
      if (!response.ok && response.error === 'Activity not found.') {
        return hiddenAutomationNotFound(action.id);
      }
      const applied = await undo.save?.(readConfiguration, response);
      return respondMutation(action.type, response, true, current, applied);
    }
    case 'automation.disable': {
      const current = await find(action.id);
      if (!current) return hiddenAutomationNotFound(action.id);
      const existingFailure = await currentActivityFailure(current, 'disable');
      if (existingFailure) return existingFailure;
      const policyFailure = currentPolicyFailure(current, 'disable');
      if (policyFailure) return policyFailure;
      const readConfiguration = readSnapshot(current);
      const undo: UndoRecord = { save: null };
      const disableRefusal = await scheduleChangeRefusal(runtime, undo);
      if (disableRefusal) return disableRefusal;
      let guardRefusal: AppAdvisorActionResponse | undefined;
      const authorize = async (fresh: ScheduledActivity): Promise<boolean> => {
        guardRefusal = await queuedRefusal({
          access: (view) => currentActivityFailure(fresh, 'disable', view),
          stale: () => changedSince(readConfiguration, fresh),
          others: () => Promise.resolve(currentPolicyFailure(fresh, 'disable')),
        });
        return guardRefusal === undefined;
      };
      const response = await disable(action.id, authorize);
      if (guardRefusal) return guardRefusal;
      if (!response.ok && response.error === 'Activity not found.') {
        return hiddenAutomationNotFound(action.id);
      }
      const applied = await undo.save?.(readConfiguration, response);
      return respondMutation(action.type, response, true, undefined, applied);
    }
    case 'automation.delete': {
      const current = await find(action.id);
      if (!current) {
        const authorizeMissing = (): Promise<boolean> => Promise.resolve(false);
        const deleteRequest = { id: action.id };
        const response = callerContext
          ? await service.delete(deleteRequest, authorizeMissing, callerContext)
          : await service.delete(deleteRequest, authorizeMissing);
        return respondMutation(action.type, response, false);
      }
      const existingFailure =
        (await currentActivityFailure(current, 'delete')) ??
        (await sharedWorkflowDeleteFailure(current));
      if (existingFailure) return existingFailure;
      const readConfiguration = readSnapshot(current);
      const deleteRefusal = await scheduleChangeRefusal(runtime);
      if (deleteRefusal) return deleteRefusal;
      let guardRefusal: AppAdvisorActionResponse | undefined;
      const authorize = async (fresh: ScheduledActivity): Promise<boolean> => {
        guardRefusal = await queuedRefusal({
          access: (view) => currentActivityFailure(fresh, 'delete', view),
          stale: () => changedSince(readConfiguration, fresh),
          others: () => sharedWorkflowDeleteFailure(fresh),
        });
        return guardRefusal === undefined;
      };
      const deleteRequest = { id: action.id };
      const response = await service.delete(
        deleteRequest,
        authorize,
        callerContext,
        workflowAuthorForAgentChat(authorChatForRuntime(runtime)),
      );
      if (guardRefusal) return guardRefusal;
      return respondMutation(action.type, response, false);
    }
    case 'automation.run_now': {
      const current = await find(action.id);
      if (!current) return hiddenAutomationNotFound(action.id);
      const existingFailure = await currentActivityFailure(current, 'run_now');
      if (existingFailure) return existingFailure;
      const policyFailure = currentPolicyFailure(current, 'run_now');
      if (policyFailure) return policyFailure;
      let guardRefusal: AppAdvisorActionResponse | undefined;
      const authorize = async (fresh: ScheduledActivity): Promise<boolean> => {
        guardRefusal =
          (await currentActivityFailure(
            fresh,
            'run_now',
            await freshOwnerView(),
          )) ?? undefined;
        if (guardRefusal) return false;
        guardRefusal = currentPolicyFailure(fresh, 'run_now') ?? undefined;
        return guardRefusal === undefined;
      };
      const runRequest = { id: action.id };
      const response = await service.runNow(
        runRequest,
        authorize,
        callerContext,
        {
          agent: true,
          ...(await startedWorkRecord(authorChatForRuntime(runtime))),
          turnOrigin: await turnOriginOf(runtime),
        },
      );
      if (guardRefusal) return guardRefusal;
      if (!response.ok && response.error === 'Activity not found.') {
        return hiddenAutomationNotFound(action.id);
      }
      if (!response.ok) return ipcFailure(response.error);
      const success = ok({ run: response.run });
      if (!response.run) return success;
      const run = response.run;
      const receipts: unknown[] = [
        buildAutomationRunArtifactReceipt(current, run),
      ];
      const executionId = run.result?.pipelineExecutionId;
      const projectId = run.result?.projectId;
      const worktreeId = run.result?.worktreeId;
      const pipeline =
        current.action.type === 'worktree_pipeline'
          ? pipelineStore.getPipeline(current.action.pipelineId)
          : undefined;
      if (
        executionId &&
        projectId &&
        worktreeId &&
        current.action.type === 'worktree_pipeline'
      ) {
        receipts.push(
          buildPipelineRunArtifactReceipt({
            operation: action.type,
            executionId,
            pipelineId: current.action.pipelineId,
            pipelineName:
              pipeline?.success && pipeline.data
                ? pipeline.data.info.name
                : current.action.pipelineId,
            initialStatus: 'pending',
            queuedAt: run.startedAt,
            projectId,
            worktreeId,
            navigationTarget: {
              kind: 'pipeline_execution',
              executionId,
              projectId,
              worktreeId,
            },
          }),
        );
      }
      return withAgentArtifacts(success, receipts);
    }
    default:
      return null;
  }
}

export function appAdvisorAutomationRuntime(
  destination: { projectId: string; worktreeId: string; chatId: string },
  getWindow: () => BrowserWindow | null,
): AgentResourceActionRuntime {
  return {
    projectId: destination.projectId,
    worktreeId: destination.worktreeId,
    chatId: destination.chatId,
    cwd: getBotHomeDirForProjectId(destination.projectId),
    executionScope: 'directory',
    getWindow,
  };
}

export async function agentListedScheduleIds(
  runtime: AgentResourceActionRuntime,
  removedStandIns?: readonly ScheduledActivity[],
): Promise<ReadonlySet<string>> {
  let response: AppAdvisorActionResponse | null;
  try {
    response = await automationAction(
      { type: 'automation.list', includeRuns: false },
      runtime,
      removedStandIns,
    );
  } catch {
    return new Set();
  }
  const result: unknown = response?.ok === true ? response.result : undefined;
  const activities =
    typeof result === 'object' &&
    result !== null &&
    'activities' in result &&
    Array.isArray(result.activities)
      ? result.activities
      : [];
  return new Set(
    activities.flatMap((activity: unknown): string[] =>
      typeof activity === 'object' &&
      activity !== null &&
      'id' in activity &&
      typeof activity.id === 'string'
        ? [activity.id]
        : [],
    ),
  );
}

function stoppedRefusal(
  runtime: AgentResourceActionRuntime,
): AppAdvisorActionResponse | undefined {
  return runtime.signal?.aborted
    ? { requestId: '', ok: false, error: SCHEDULE_CHANGE_STOPPED_ERROR }
    : undefined;
}

async function scheduleChangeRefusal(
  runtime: AgentResourceActionRuntime,
  undo?: UndoRecord,
): Promise<AppAdvisorActionResponse | null> {
  if (runtime.scheduleChange?.hostFollowUp) return null;
  const stopped = stoppedRefusal(runtime);
  if (stopped) return stopped;
  if (!isBotsExperimentEnabled()) return null;
  const chat = runtime.approvalChat ??
    runtime.authorChat ?? {
      projectId: runtime.projectId,
      worktreeId: runtime.worktreeId,
      chatId: runtime.chatId,
    };
  const botId = botIdForProjectId(chat.projectId);
  if (undo && botId !== null) {
    const undoStore = await import('../automations/routine-change-undo');
    undo.save = (before, response): Promise<RoutineChangeApplied | undefined> =>
      undoStore.recordRoutineChange(
        { chatId: chat.chatId, botId },
        before,
        response,
      );
  }
  return null;
}

interface UndoRecord {
  save:
    | ((
        before: Parameters<typeof recordRoutineChange>[1],
        response: Parameters<typeof recordRoutineChange>[2],
      ) => Promise<RoutineChangeApplied | undefined>)
    | null;
}

async function scheduleAction(
  action: AgentResourceAction,
  runtime: AgentResourceActionRuntime,
): Promise<AppAdvisorActionResponse | null> {
  if (action.type !== 'automation.update')
    return automationAction(action, runtime);
  const { getAutomationsService } = await import('../automations/service');
  return getAutomationsService().whileEditingSchedule(action.id, () =>
    automationAction(action, runtime),
  );
}

export async function dispatchAgentResourceAction(
  action: AgentResourceAction,
  runtime: AgentResourceActionRuntime,
): Promise<AppAdvisorActionResponse> {
  try {
    const changesSchedule =
      action.type === 'automation.create' ||
      action.type === 'automation.update' ||
      action.type === 'automation.disable' ||
      action.type === 'automation.delete' ||
      action.type === 'automation.run_now';
    if (
      changesSchedule &&
      (await refusesAutomationTurnScheduleMutation(
        runtime.authorChat ?? runtime,
      ))
    )
      return {
        requestId: '',
        ok: false,
        error: AUTOMATION_TURN_SCHEDULE_ERROR,
      };
    return (
      (await skillAction(action)) ??
      (await pipelineAction(action, runtime)) ??
      (await scheduleAction(action, runtime)) ??
      failure('unsupported_action', `${action.type} is not a resource action.`)
    );
  } catch (cause) {
    return agentResourceActionFailure(cause);
  }
}

const AGENT_SCHEDULE_PATCH_FIELDS: ReadonlySet<string> = new Set([
  'name',
  'schedule',
  'action',
  'enabled',
  'ifCommand',
  'targetRequirement',
  'installedFrom',
  'dependencies',
  'artifactRepublish',
] satisfies Array<keyof Omit<AutomationUpdateRequest, 'id'>>);

function staleScheduleApproval(
  approved: ScheduleApprovalConfiguration | undefined,
  current: ScheduledActivity,
  resolveWorktreeReferences: (action: AutomationAction) => AutomationAction,
): AppAdvisorActionResponse | undefined {
  if (
    approved &&
    !isDeepStrictEqual(
      withResolvedWorktreeReferences(approved, resolveWorktreeReferences),
      withResolvedWorktreeReferences(
        scheduleApprovalConfiguration(current),
        resolveWorktreeReferences,
      ),
    )
  )
    return failure(
      'authorization_conflict',
      'The schedule changed while this change was being made, so nothing changed. Read it again before changing it.',
    );
  return undefined;
}
