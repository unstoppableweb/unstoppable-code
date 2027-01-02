import type { WorkflowProvenanceAuthor } from '@canopy/protocol/pipelines';
import { workflowAuthorForAgentChat } from '../lib/workflow-provenance-author';
import { DESKTOP_SCHEDULE_AUTHOR } from './schedule-provenance';
import { isDeepStrictEqual } from 'node:util';
import { isWorkflowAssistantChat } from '../lib/workflow-assistant-authorship';
import { isInstalledSharedDefinition } from '@canopy/desktop-shared/lib/automation-install';
import {
  ownedPipelineToChatAction,
  type ChatAutomationAction,
} from '@canopy/desktop-shared/lib/chat-automation-conversion';
import type { PipelineData } from '@canopy/execution-engine/types/pipeline';
import type {
  AutomationAction,
  AutomationCreateRequest,
  AutomationMutationResponse,
  AutomationUpdateRequest,
  ScheduledActivity,
} from '@canopy/desktop-shared/types';
import type { PipelineAgentAuthor } from '@canopy/execution-engine/types/pipeline';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { isCoworkWorkspace } from '../lib/workspace-registry';
import {
  personTakeoverHolds,
  setUserPipelineOwnerAutomation,
  type PersonAuthorship,
} from '../pipelines/pipeline-local-metadata-store';
import { getStoredPipelineBySource } from '../pipelines/pipeline-service';
import { agentDispatchTargetRefusal } from './agent-dispatch-target';
import { isTakeoverAgentSchedule } from './bot-home-schedule';
import {
  convertsToOwnedChatPipeline,
  impliedChatTargetRequirement,
  regeneratedOwnedChatAction,
  saveOwnedChatPipeline,
} from './chat-automation-conversion';
import {
  nativeGrantAuthority,
  ownedPipelineAuthority,
  sameNativeGrantAuthority,
  withNativeGrantAuthority,
} from './chat-automation-native-grant';
import {
  deleteOwnedPipeline,
  ownedChatPipelineState,
  ownedPipelineId,
} from './owned-pipeline';
import { projectOwnedChatAutomation } from './owned-chat-projection';
import {
  bundledPackageHolder,
  isSharedByOtherSchedules,
  ownedPipelineFacts,
  possibleStoredSchedulePipelineId,
  scheduleInstall,
  scheduledUserPipelineId,
  sharedPipelineRelease,
  surelyRunsUserPipeline,
} from './workflow-schedules';
import {
  getAutomationsService,
  UnconfirmedAutomationCommit,
  type AutomationsService,
  type AutomationTrustedCreate,
  type AutomationTrustedUpdate,
  type AutomationTrustedWrite,
} from './service';

const PERSON = { agentAuthor: null } as const;

export interface FormSaveCaller {
  readonly provenance?: WorkflowProvenanceAuthor;
  readonly personEditor?: true;
  readonly artifactBinder?: true;
  readonly createdByAccountId?: string;
  readonly createdByDeviceId?: string;
}

function withArtifactRepublishFailure(
  saved: AutomationMutationResponse,
  final: AutomationMutationResponse,
): AutomationMutationResponse {
  return saved.ok && saved.artifactRepublishFailure && final.ok
    ? { ...final, artifactRepublishFailure: saved.artifactRepublishFailure }
    : final;
}

async function projected(
  response: AutomationMutationResponse,
  service: AutomationsService,
): Promise<AutomationMutationResponse> {
  return response.ok && response.activity
    ? {
        ...response,
        activity: projectOwnedChatAutomation(
          response.activity,
          await service.allActivities(),
        ),
      }
    : response;
}

async function convertSaved(
  saved: AutomationMutationResponse,
  service: AutomationsService,
  committed?: ScheduledActivity,
  provenance?: WorkflowProvenanceAuthor,
): Promise<AutomationMutationResponse> {
  if (!saved.ok || !saved.activity) return saved;
  const activity = committed ?? saved.activity;
  if (!convertsToOwnedChatPipeline(activity)) return saved;
  const converted = await service.replaceWithOwnedPipeline(
    activity.id,
    (fresh) => saveOwnedChatPipeline(fresh, undefined, provenance),
    { expectedUpdatedAt: activity.updatedAt },
  );
  if (converted.ok) return converted;
  logMainProcessWarn('Kept a chat automation native; it could not convert', {
    operation: 'convert-chat-automation',
  });
  return saved;
}

export async function createAutomationFromForm(
  request: AutomationCreateRequest,
  service: AutomationsService = getAutomationsService(),
  caller: FormSaveCaller = {},
): Promise<AutomationMutationResponse> {
  let committed: ScheduledActivity | undefined;
  const created = await service.create(request, {
    ...PERSON,
    ...caller,
    onScheduleCommitted(activity): void {
      committed = activity;
    },
  });
  return withArtifactRepublishFailure(
    created,
    await projected(await convertSaved(created, service, committed), service),
  );
}

export async function convertCreatedSharedBotRoutine(
  created: AutomationMutationResponse,
  service: AutomationsService = getAutomationsService(),
): Promise<AutomationMutationResponse> {
  if (!created.ok || created.created === false) return created;
  return convertSaved(created, service);
}

interface UpdateWriter {
  provenance?: WorkflowProvenanceAuthor;
  agentAuthor: PipelineAgentAuthor | null | undefined;
  personEditor?: true;
  artifactBinder?: true;
  authorize?: (activity: ScheduledActivity) => Promise<boolean>;
  callerContext?: WorkspaceContext;
  botScheduleLimit?: true;
}

interface AgentUpdateWriter extends UpdateWriter {
  agentAuthor: PipelineAgentAuthor | null;
  botScheduleLimit: true;
  authorizeNative?: (action: AutomationAction) => Promise<boolean>;
}

const PERSON_WRITER: UpdateWriter = PERSON;

const SCHEDULE_EDITOR: UpdateWriter = { agentAuthor: undefined };

export const OWNED_PIPELINE_SHARED =
  'Its workflow is shared by other schedules, so you edit it there.';

export const OWNED_PIPELINE_SHARED_FOR_AGENT =
  'This schedule’s workflow is shared by other schedules. Edit that workflow with pipeline.update, or send the schedule’s worktree_pipeline action.';

function writeUpdate(
  request: AutomationUpdateRequest,
  writer: UpdateWriter,
  service: AutomationsService,
  trusted: Omit<AutomationTrustedUpdate, 'agentAuthor'> = {},
): Promise<AutomationMutationResponse> {
  return service.update(request, writer.authorize, writer.callerContext, {
    ...trusted,
    agentAuthor: writer.agentAuthor,
    provenance: writer.provenance,
    ...(writer.personEditor ? { personEditor: writer.personEditor } : {}),
    ...(writer.artifactBinder ? { artifactBinder: writer.artifactBinder } : {}),
    ...(writer.botScheduleLimit
      ? { botScheduleLimit: writer.botScheduleLimit }
      : {}),
  });
}

function editedActivity(
  request: AutomationUpdateRequest,
  stored: ScheduledActivity,
  action: AutomationAction,
  writer: UpdateWriter,
): ScheduledActivity {
  const targetRequirement =
    request.targetRequirement === undefined
      ? stored.targetRequirement
      : (request.targetRequirement ?? undefined);
  return {
    ...stored,
    name: request.name ?? stored.name,
    action,
    agentAuthor:
      writer.agentAuthor === undefined
        ? stored.agentAuthor
        : (writer.agentAuthor ?? undefined),
    targetRequirement,
    ...(request.installedFrom !== undefined
      ? { installedFrom: request.installedFrom }
      : {}),
  };
}

interface ConvertedBack {
  request: AutomationUpdateRequest;
  trusted: Omit<AutomationTrustedWrite, 'agentAuthor'>;
}

function convertedBack(
  request: AutomationUpdateRequest,
  action: ChatAutomationAction,
): ConvertedBack {
  if (request.targetRequirement !== undefined)
    return { request: { ...request, action }, trusted: {} };
  return {
    request: {
      ...request,
      action,
      targetRequirement: impliedChatTargetRequirement(action),
    },
    trusted: { restoresImpliedTargetRequirement: true },
  };
}

function chatActionOf(
  action: AutomationAction | undefined,
): ChatAutomationAction | undefined {
  return action?.type === 'worktree_prompt' ||
    action?.type === 'standalone_prompt' ||
    action?.type === 'app_advisor_prompt' ||
    action?.type === 'worktree_session_prompt'
    ? action
    : undefined;
}

async function regenerateOwned(
  request: AutomationUpdateRequest,
  edited: ScheduledActivity,
  pipelineId: string,
  previous: PipelineData,
  writer: UpdateWriter,
  service: AutomationsService,
): Promise<AutomationMutationResponse | undefined> {
  if (!convertsToOwnedChatPipeline(edited)) return undefined;
  const targetRefusal = await service.nativeTargetRefusal(edited);
  if (targetRefusal) return { ok: false, error: targetRefusal };
  let action: AutomationAction;
  try {
    action = regeneratedOwnedChatAction(edited, pipelineId);
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
  return writeUpdate(
    {
      ...request,
      action,
      ...(request.targetRequirement ? { targetRequirement: null } : {}),
    },
    writer,
    service,
    {
      regeneratesOwnedPipeline: () =>
        saveOwnedChatPipeline(edited, {
          pipelineId,
          previous,
          provenance:
            writer.provenance ??
            (writer.agentAuthor
              ? workflowAuthorForAgentChat(writer.agentAuthor.chat)
              : DESKTOP_SCHEDULE_AUTHOR),
          withholdGrant:
            writer.agentAuthor === undefined &&
            edited.agentAuthor !== undefined,
        }),
    },
  );
}

export const OWNED_PIPELINE_CHANGED =
  'Its workflow was changed since you opened it. Reopen the schedule to see it.';

function ownedPipelineMatchesChat(
  stored: ScheduledActivity,
  current: PipelineData | undefined,
): boolean {
  const { action } = stored;
  return (
    action.type === 'worktree_pipeline' &&
    current !== undefined &&
    ownedPipelineToChatAction(
      current.content,
      action.inputs ?? {},
      isCoworkWorkspace,
      ownedChatPipelineState(action, action.pipelineId),
    ) !== null
  );
}

function appliesSharedUpdate(
  request: AutomationUpdateRequest,
  stored: ScheduledActivity,
): boolean {
  return (
    request.installedFrom !== undefined &&
    stored.installedFrom !== undefined &&
    request.installedFrom.remoteId === stored.installedFrom.remoteId &&
    (request.installedFrom.sourceKind ?? 'shared') ===
      (stored.installedFrom.sourceKind ?? 'shared')
  );
}

export async function updateAutomationFromForm(
  request: AutomationUpdateRequest,
  service: AutomationsService = getAutomationsService(),
  caller: FormSaveCaller = {},
): Promise<AutomationMutationResponse> {
  const stored = (await service.list()).activities.find(
    (entry) => entry.id === request.id,
  );
  const owned = stored ? ownedPipelineId(stored) : undefined;
  const activities = await service.allActivities();
  if (
    stored &&
    owned !== undefined &&
    chatActionOf(request.action) !== undefined &&
    !appliesSharedUpdate(request, stored) &&
    isSharedByOtherSchedules(activities, stored, owned)
  )
    return { ok: false, error: OWNED_PIPELINE_SHARED };
  const release =
    stored && owned !== undefined
      ? sharedPipelineRelease(activities, stored, owned, request.action)
      : undefined;
  const scheduled = stored ? scheduledUserPipelineId(stored) : undefined;
  const writer: UpdateWriter = {
    ...(scheduled !== undefined ? SCHEDULE_EDITOR : PERSON_WRITER),
    ...caller,
  };
  const loaded =
    owned === undefined ? undefined : getStoredPipelineBySource('user', owned);
  const current = loaded?.success ? loaded.data : undefined;
  const replacesInstalled =
    stored !== undefined &&
    owned !== undefined &&
    appliesSharedUpdate(request, stored) &&
    isInstalledSharedDefinition(stored.installedFrom, owned);
  if (
    stored &&
    owned !== undefined &&
    !replacesInstalled &&
    request.action !== undefined &&
    request.action.type !== 'worktree_pipeline' &&
    !ownedPipelineMatchesChat(stored, current)
  ) {
    await service.republish();
    return { ok: false, error: OWNED_PIPELINE_CHANGED };
  }
  if (
    stored &&
    owned !== undefined &&
    current !== undefined &&
    !replacesInstalled &&
    request.action !== undefined
  ) {
    const regenerated = await regenerateOwned(
      request,
      editedActivity(request, stored, request.action, writer),
      owned,
      current,
      writer,
      service,
    );
    if (regenerated)
      return withArtifactRepublishFailure(
        regenerated,
        await projected(regenerated, service),
      );
  }
  const chatBack =
    stored && owned !== undefined ? chatActionOf(request.action) : undefined;
  const back = chatBack ? convertedBack(request, chatBack) : undefined;
  let committed: ScheduledActivity | undefined;
  const updated = await service.update(
    back ? back.request : request,
    undefined,
    undefined,
    {
      ...back?.trusted,
      onScheduleCommitted(activity): void {
        committed = activity;
      },
      agentAuthor: writer.agentAuthor,
      provenance: writer.provenance,
      ...(writer.personEditor ? { personEditor: writer.personEditor } : {}),
      ...(writer.artifactBinder
        ? { artifactBinder: writer.artifactBinder }
        : {}),
      ...(release ? { releasesOwnedPipeline: release } : {}),
    },
  );
  if (!updated.ok || !updated.activity) return updated;
  if (
    stored &&
    owned !== undefined &&
    ownedPipelineId(updated.activity) !== owned
  ) {
    if (replacesInstalled) await setUserPipelineOwnerAutomation(owned, null);
    else await deleteOwnedPipeline(stored, current?.info.revision ?? null);
  }
  if (ownedPipelineId(updated.activity) === undefined)
    return withArtifactRepublishFailure(
      updated,
      await projected(await convertSaved(updated, service, committed), service),
    );
  return withArtifactRepublishFailure(
    updated,
    await projected(updated, service),
  );
}

function agentTargetRefusal(
  action: unknown,
): AutomationMutationResponse | null {
  const error = agentDispatchTargetRefusal(action);
  return error === null ? null : { ok: false, error };
}

export async function createAutomationForAgent(
  request: AutomationCreateRequest,
  trusted: AutomationTrustedCreate,
  service: AutomationsService = getAutomationsService(),
): Promise<AutomationMutationResponse> {
  const created = await service.create(request, {
    ...trusted,
    artifactBinder: true,
  });
  if (!created.ok || !created.activity) return created;
  if (!convertsToOwnedChatPipeline(created.activity)) return created;
  return withArtifactRepublishFailure(
    created,
    await convertSaved(
      created,
      service,
      undefined,
      trusted.provenance ?? undefined,
    ),
  );
}

export const AUTOMATION_CHANGED_MEANWHILE =
  'This schedule changed while it was being updated. Read it again with automation.get, then retry.';

export const OWNED_PIPELINE_HAND_EDITED =
  'This schedule runs a workflow that was changed by hand. Edit that workflow with pipeline.update, or send the schedule’s worktree_pipeline action.';

export async function updateAutomationForAgent(
  request: AutomationUpdateRequest,
  agentWriter: AgentUpdateWriter,
  service: AutomationsService = getAutomationsService(),
): Promise<AutomationMutationResponse> {
  const writer: AgentUpdateWriter = { ...agentWriter, artifactBinder: true };
  if (writer.agentAuthor !== null)
    return updateAutomationAs(request, writer, service);
  const snapshot = writer.callerContext
    ? await service.listForContext(writer.callerContext)
    : await service.list();
  const stored = snapshot.activities.find((entry) => entry.id === request.id);
  const storedAuthor = stored?.agentAuthor;
  const keepsAuthor =
    storedAuthor !== undefined && !isWorkflowAssistantChat(storedAuthor.chat);
  let authorChanged = false;
  const { authorize } = writer;
  const personWriter = {
    ...writer,
    agentAuthor: keepsAuthor ? undefined : null,
    authorize: async (fresh: ScheduledActivity): Promise<boolean> => {
      if (!isDeepStrictEqual(fresh.agentAuthor, storedAuthor)) {
        authorChanged = true;
        return false;
      }
      return authorize ? authorize(fresh) : true;
    },
  };
  const response =
    keepsAuthor &&
    stored !== undefined &&
    ownedPipelineId(stored) !== undefined &&
    request.action === undefined
      ? await writeUpdate(request, personWriter, service)
      : await updateAutomationAs(request, personWriter, service);
  return authorChanged
    ? { ok: false, error: AUTOMATION_CHANGED_MEANWHILE }
    : response;
}

export async function undoAgentAutomationUpdate(
  request: AutomationUpdateRequest,
  stored: ScheduledActivity,
  writer: Pick<UpdateWriter, 'authorize' | 'callerContext'>,
  service: AutomationsService,
): Promise<AutomationMutationResponse> {
  return updateAutomationAs(
    request,
    {
      ...writer,
      agentAuthor: stored.agentAuthor,
      provenance: DESKTOP_SCHEDULE_AUTHOR,
    },
    service,
  );
}

function gainsUnapprovedPackage(
  activities: readonly ScheduledActivity[],
  activity: ScheduledActivity,
): boolean {
  const { agentAuthor, ...persons } = activity;
  void agentAuthor;
  return (
    persons.installedFrom?.capabilityPackage !== undefined ||
    scheduleInstall(activities, persons) !== undefined ||
    bundledPackageHolder(activities, persons)?.installedFrom
      ?.capabilityPackage !== undefined
  );
}

export const AGENT_SCHEDULES_KEPT =
  "This workflow is yours, but some schedules an agent created couldn't be changed. Remove them and add them again yourself.";

export const AGENT_SCHEDULES_UNCONFIRMED =
  "This workflow is yours, but some of its schedules couldn't be confirmed. Check them on the Trigger tab.";

export async function takeOverAgentSchedules(
  pipelineId: string,
  provenance: WorkflowProvenanceAuthor,
  approved: PersonAuthorship | undefined,
  service: AutomationsService = getAutomationsService(),
): Promise<string | undefined> {
  const warnKept = (reason: unknown): void =>
    logMainProcessWarn(
      '[automations] Make yours kept an agent schedule:',
      reason,
    );
  let schedules: ScheduledActivity[];
  try {
    schedules = (await service.allActivities()).filter(
      (activity) =>
        isTakeoverAgentSchedule(activity) &&
        possibleStoredSchedulePipelineId(activity) === pipelineId,
    );
  } catch (error) {
    warnKept(error);
    return AGENT_SCHEDULES_UNCONFIRMED;
  }
  let kept = false;
  let unconfirmed = false;
  for (const stored of schedules) {
    if (!surelyRunsUserPipeline(stored, pipelineId)) {
      kept = true;
      continue;
    }
    const { agentAuthor, action } = stored;
    try {
      const response = await writeUpdate(
        { id: stored.id },
        {
          agentAuthor: null,
          provenance,
          authorize: async (fresh) =>
            isDeepStrictEqual(fresh.agentAuthor, agentAuthor) &&
            isDeepStrictEqual(fresh.action, action) &&
            approved !== undefined &&
            !gainsUnapprovedPackage(await service.allActivities(), fresh) &&
            personTakeoverHolds(pipelineId, approved.at, approved.contentHash),
        },
        service,
      );
      if (response.ok) continue;
      kept = true;
      warnKept(response.error);
    } catch (error) {
      if (error instanceof UnconfirmedAutomationCommit) unconfirmed = true;
      else kept = true;
      warnKept(error);
    }
  }
  if (kept) return AGENT_SCHEDULES_KEPT;
  return unconfirmed ? AGENT_SCHEDULES_UNCONFIRMED : undefined;
}

async function updateAutomationAs(
  request: AutomationUpdateRequest,
  writer: UpdateWriter & Pick<AgentUpdateWriter, 'authorizeNative'>,
  service: AutomationsService,
): Promise<AutomationMutationResponse> {
  const snapshot = writer.callerContext
    ? await service.listForContext(writer.callerContext)
    : await service.list();
  const stored = snapshot.activities.find((entry) => entry.id === request.id);
  const refused =
    writer.agentAuthor === null
      ? null
      : agentTargetRefusal(request.action ?? stored?.action);
  if (refused) return refused;
  const owned = stored ? ownedPipelineId(stored) : undefined;
  if (
    !stored ||
    owned === undefined ||
    stored.action.type !== 'worktree_pipeline'
  ) {
    const updated = await writeUpdate(request, writer, service);
    if (
      updated.ok &&
      updated.activity &&
      convertsToOwnedChatPipeline(updated.activity)
    )
      return withArtifactRepublishFailure(
        updated,
        await convertSaved(updated, service, undefined, writer.provenance),
      );
    return updated;
  }
  const activities = await service.allActivities();
  if (isSharedByOtherSchedules(activities, stored, owned)) {
    if (chatActionOf(request.action) !== undefined)
      return { ok: false, error: OWNED_PIPELINE_SHARED_FOR_AGENT };
    const release = sharedPipelineRelease(
      activities,
      stored,
      owned,
      request.action,
    );
    const updated = await writeUpdate(
      request,
      writer,
      service,
      release ? { releasesOwnedPipeline: release } : {},
    );
    if (
      updated.ok &&
      updated.activity &&
      ownedPipelineId(updated.activity) !== owned
    )
      await deleteOwnedPipeline(stored);
    return updated;
  }
  const loaded = getStoredPipelineBySource('user', owned);
  const current = loaded.success ? loaded.data : undefined;
  const sentChat =
    request.action !== undefined && request.action.type !== 'worktree_pipeline'
      ? request.action
      : undefined;
  if (sentChat && !ownedPipelineMatchesChat(stored, current))
    return { ok: false, error: OWNED_PIPELINE_HAND_EDITED };
  const fromPipeline =
    current !== undefined
      ? ownedPipelineToChatAction(
          current.content,
          stored.action.inputs ?? {},
          isCoworkWorkspace,
          ownedChatPipelineState(stored.action, owned),
        )
      : null;
  const authority =
    fromPipeline === null || current === undefined
      ? undefined
      : ownedPipelineAuthority(
          stored.id,
          ownedPipelineFacts(owned, current.content),
          fromPipeline,
        );
  const chat =
    sentChat ??
    (request.action === undefined && fromPipeline !== null
      ? withNativeGrantAuthority(fromPipeline, authority)
      : undefined);
  if (chat === undefined || current === undefined) {
    const updated = await writeUpdate(request, writer, service);
    if (
      updated.ok &&
      updated.activity &&
      ownedPipelineId(updated.activity) !== owned
    )
      await deleteOwnedPipeline(stored, current?.info.revision ?? null);
    return updated;
  }
  let changedMeanwhile = false;
  const guarded: UpdateWriter = sentChat
    ? writer
    : {
        ...writer,
        authorize: async (fresh: ScheduledActivity): Promise<boolean> => {
          if (!isDeepStrictEqual(fresh.action, stored.action)) {
            changedMeanwhile = true;
            return false;
          }
          return writer.authorize ? writer.authorize(fresh) : true;
        },
      };
  const changed = (
    response: AutomationMutationResponse,
  ): AutomationMutationResponse =>
    changedMeanwhile
      ? { ok: false, error: AUTOMATION_CHANGED_MEANWHILE }
      : response;
  const edited = editedActivity(request, stored, chat, writer);
  const { authorizeNative } = writer;
  const nativeWriter: UpdateWriter = authorizeNative
    ? {
        ...guarded,
        authorize: async (fresh: ScheduledActivity): Promise<boolean> =>
          (guarded.authorize ? await guarded.authorize(fresh) : true) &&
          authorizeNative(chat),
      }
    : guarded;
  const regenerated = await regenerateOwned(
    request,
    edited,
    owned,
    current,
    sameNativeGrantAuthority(nativeGrantAuthority(chat), authority)
      ? guarded
      : nativeWriter,
    service,
  );
  if (regenerated) return changed(regenerated);
  const chatBack = chatActionOf(chat);
  const back = chatBack ? convertedBack(request, chatBack) : undefined;
  const updated = await writeUpdate(
    back ? back.request : { ...request, action: chat },
    nativeWriter,
    service,
    back?.trusted,
  );
  if (
    updated.ok &&
    updated.activity &&
    ownedPipelineId(updated.activity) !== owned
  )
    await deleteOwnedPipeline(stored, current.info.revision ?? null);
  return changed(updated);
}
