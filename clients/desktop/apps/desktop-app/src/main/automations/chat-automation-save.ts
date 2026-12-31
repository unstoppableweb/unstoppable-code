/**
 * A person's automation save from the edit form (CAN-4551, 7b). A convertible
 * chat automation is stored as a pipeline it owns, or its owned pipeline is
 * regenerated in place. An edit that no longer converts, such as one pinned
 * to an Agent route, stores the native chat action from the form and deletes
 * the owned pipeline.
 *
 * D4 sends, the Home scheduled task and other actions that stay native keep
 * today's save. A failed conversion leaves the native save in place, which
 * runs as it always did. Agent writes never come through here.
 */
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
import { setUserPipelineOwnerAutomation } from '../pipelines/pipeline-local-metadata-store';
import { getStoredPipelineBySource } from '../pipelines/pipeline-service';
import { agentDispatchTargetRefusal } from './agent-dispatch-target';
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
  isSharedByOtherSchedules,
  ownedPipelineFacts,
  scheduledUserPipelineId,
  sharedPipelineRelease,
} from './workflow-schedules';
import {
  getAutomationsService,
  type AutomationsService,
  type AutomationTrustedCreate,
  type AutomationTrustedUpdate,
  type AutomationTrustedWrite,
} from './service';

/** A person writing the automation clears any agent marker. */
const PERSON = { agentAuthor: null } as const;

/**
 * Who is saving through the form, as the host derived it. CAN-7409:
 * `provenance` is the history's author for this save. CAN-8019 (A11): only
 * the renderer's editor handlers pass `personEditor` and `artifactBinder`,
 * which lets the save set `artifactRepublish`; an install that reuses this
 * save does not.
 */
export interface FormSaveCaller {
  readonly provenance?: WorkflowProvenanceAuthor;
  readonly personEditor?: true;
  readonly artifactBinder?: true;
}

/** Keeps a save's grant failure on the response a later step returns. */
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

/**
 * Converts a saved native automation; a failure keeps the native save.
 * `provenance` names the writer in the new workflow's history.
 */
async function convertSaved(
  saved: AutomationMutationResponse,
  service: AutomationsService,
  committed?: ScheduledActivity,
  provenance?: WorkflowProvenanceAuthor,
): Promise<AutomationMutationResponse> {
  if (!saved.ok || !saved.activity) return saved;
  const activity = committed ?? saved.activity;
  if (!convertsToOwnedChatPipeline(activity)) return saved;
  // Only the revision this save wrote may convert. The display receipt can
  // contain a newer revision when the grant request outlives the save.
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

/**
 * CAN-9819 Rule V: a routine a shared Bot's Add just wrote on, with the
 * person's consent, converts as the form's create converts its save. One a
 * keyed create returned (`created: false`) is left to the startup
 * migration: this revision guard would cover only edits made after it.
 */
export async function convertCreatedSharedBotRoutine(
  created: AutomationMutationResponse,
  service: AutomationsService = getAutomationsService(),
): Promise<AutomationMutationResponse> {
  if (!created.ok || created.created === false) return created;
  return convertSaved(created, service);
}

/** Who writes an update, and the guard and context it writes with. */
interface UpdateWriter {
  provenance?: WorkflowProvenanceAuthor;
  /** `undefined` keeps the record's author (CAN-5782). */
  agentAuthor: PipelineAgentAuthor | null | undefined;
  /** A person's automation editor. */
  personEditor?: true;
  /** CAN-8019: the editor or an agent, the writers of `artifactRepublish`. */
  artifactBinder?: true;
  authorize?: (activity: ScheduledActivity) => Promise<boolean>;
  callerContext?: WorkspaceContext;
  /** CAN-8174: an agent's write, held to the per-Bot schedule limit. */
  botScheduleLimit?: true;
}

/** An agent's write, which may also have to be allowed a native action. */
interface AgentUpdateWriter extends UpdateWriter {
  /**
   * `null`: the workflow assistant in a turn the person started, whose write
   * is the person's (see {@link updateAutomationForAgent}).
   */
  agentAuthor: PipelineAgentAuthor | null;
  botScheduleLimit: true;
  /**
   * Whether the agent may write `action` as a native action, checked before
   * converting back: its own access, which the converted action didn't need.
   */
  authorizeNative?: (action: AutomationAction) => Promise<boolean>;
}

const PERSON_WRITER: UpdateWriter = PERSON;

/**
 * CAN-5782: a person's edit of a workflow schedule keeps its author, so an
 * agent-written schedule's runs stay agent-originated.
 */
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

/**
 * The activity as the update would store it with chat action `action`: the
 * request's name, run restriction (so adding one keeps it native) and install
 * provenance, and the writer's agent author, which decide whether it converts.
 */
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
    // An applied update replaces the provenance, as the update stores it.
    ...(request.installedFrom !== undefined
      ? { installedFrom: request.installedFrom }
      : {}),
  };
}

/** An update request and the trusted facts main writes it with. */
interface ConvertedBack {
  request: AutomationUpdateRequest;
  trusted: Omit<AutomationTrustedWrite, 'agentAuthor'>;
}

/**
 * A converted automation stored as its native chat action again: its run
 * restriction, which the conversion dropped, is the one the action implies,
 * unless the request sets its own (CAN-5479). Only main's restoration is
 * trusted past an install's guard; a request's own restriction isn't.
 */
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

/** The chat action an update request sends, if it sends one. */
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

/**
 * Regenerates the owned pipeline for `edited` and stores the activity in one
 * queued write; `undefined` when `edited` doesn't convert.
 */
async function regenerateOwned(
  request: AutomationUpdateRequest,
  edited: ScheduledActivity,
  pipelineId: string,
  previous: PipelineData,
  writer: UpdateWriter,
  service: AutomationsService,
): Promise<AutomationMutationResponse | undefined> {
  if (!convertsToOwnedChatPipeline(edited)) return undefined;
  // The global pipeline's write never sees the chat's own target: check it
  // as the native save would, before anything is written.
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
  // CAN-5465: the pipeline is saved inside the update, which refuses while a
  // run is in progress, so no run reads it with the inputs it replaces.
  return writeUpdate(
    {
      ...request,
      action,
      // The pipeline action takes no run restriction (CAN-5479).
      ...(request.targetRequirement ? { targetRequirement: null } : {}),
    },
    writer,
    service,
    {
      // The snapshot the hand-edit check read: a write since then fails the
      // save's revision check instead of being overwritten.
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

/**
 * Whether the workflow an automation owns, as read now, is still what its
 * chat action stands for. A workflow changed by hand, or one that can't be
 * read, is not, so a chat save must neither rebuild nor delete it.
 */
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

/** Whether the update applies a new revision of the share `stored` came from. */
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
  // CAN-5782: a chat action would regenerate the steps other schedules run.
  // CAN-6065: applying an installed workflow's shared update is meant to:
  // its other schedules run with that install.
  if (
    stored &&
    owned !== undefined &&
    chatActionOf(request.action) !== undefined &&
    !appliesSharedUpdate(request, stored) &&
    isSharedByOtherSchedules(activities, stored, owned)
  )
    return { ok: false, error: OWNED_PIPELINE_SHARED };
  // CAN-5782: an owner leaving a pipeline other schedules run releases it
  // inside the update, once nothing can refuse it.
  const release =
    stored && owned !== undefined
      ? sharedPipelineRelease(activities, stored, owned, request.action)
      : undefined;
  // CAN-5782: a person's edit of a workflow schedule keeps its author.
  const scheduled = stored ? scheduledUserPipelineId(stored) : undefined;
  const writer: UpdateWriter = {
    ...(scheduled !== undefined ? SCHEDULE_EDITOR : PERSON_WRITER),
    ...caller,
  };
  const loaded =
    owned === undefined ? undefined : getStoredPipelineBySource('user', owned);
  const current = loaded?.success ? loaded.data : undefined;
  // CAN-7285: a shared update that replaces a definition the share itself
  // installed. It isn't a stale form, and it never regenerates that
  // definition in place: a chat action converts back below into a new
  // pipeline and the installed one stays, unowned, as a failed update's
  // rollback expects. A pipeline converted here from a chat action keeps
  // the stale-form refusal, so a hand edit is never lost.
  const replacesInstalled =
    stored !== undefined &&
    owned !== undefined &&
    appliesSharedUpdate(request, stored) &&
    isInstalledSharedDefinition(stored.installedFrom, owned);
  // The form sends the chat action it loaded. When the workflow has been
  // changed by hand since, saving it would overwrite or delete that work:
  // refuse, and send the windows a fresh snapshot to reopen.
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
  // A chat action that no longer converts, for an automation that owns its
  // pipeline, converts it back.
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
  // Converted back, or pointed at another pipeline: it no longer owns this one.
  // Delete the revision checked above; a write since then keeps the pipeline.
  // CAN-7285: a shared update that drops a definition the share installed
  // keeps it, unowned, as the package update contract keeps a dropped
  // definition, so an update that fails later can still restore it. A
  // pipeline converted here from a chat action goes as before.
  if (
    stored &&
    owned !== undefined &&
    ownedPipelineId(updated.activity) !== owned
  ) {
    if (replacesInstalled) await setUserPipelineOwnerAutomation(owned, null);
    else await deleteOwnedPipeline(stored, current?.info.revision ?? null);
  }
  // A convertible chat action runs only as its workflow (deferred item 2), so
  // any save that leaves one stored converts it, including one that only
  // switches it on and so clears the agent marker D11 kept it native for.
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

/** An agent's create or update, refused when its target can't be its. */
function agentTargetRefusal(
  action: unknown,
): AutomationMutationResponse | null {
  const error = agentDispatchTargetRefusal(action);
  return error === null ? null : { ok: false, error };
}

/**
 * An agent's create (CAN-4551, 7c): stored as the native action, then
 * converted with the agent's marker on the automation and its pipeline, so
 * runs stay agent-originated (D11). An action whose runs D11 would refuse
 * doesn't convert, and keeps working natively.
 */
export async function createAutomationForAgent(
  request: AutomationCreateRequest,
  trusted: AutomationTrustedCreate,
  service: AutomationsService = getAutomationsService(),
): Promise<AutomationMutationResponse> {
  // The service refuses an agent's target without `dispatch` after its
  // access check, so a refusal never reveals a workflow's triggers. An agent
  // may bind `artifactRepublish` itself (CAN-8019, amended 2026-12-11).
  const created = await service.create(request, {
    ...trusted,
    artifactBinder: true,
  });
  if (!created.ok || !created.activity) return created;
  if (!convertsToOwnedChatPipeline(created.activity)) return created;
  // The conversion's response doesn't carry the save's grant failure.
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

/**
 * An agent's update (CAN-4551, 7c). A native automation updates as before,
 * then converts if the edit made it convertible (deferred item 2).
 * One that owns its pipeline is re-checked as agent-authored: while it still
 * converts, its pipeline is regenerated with the agent's marker. An update
 * that changes the plugins, approval mode or Orchestrator model its native
 * grant keeps (CAN-5479) re-mints the grant with them, as the agent's create
 * would, when the agent may write that native action. Once D11 would refuse
 * its runs, it converts back to the native action and the pipeline is
 * deleted. Its chat action is the one sent, else the one its pipeline stands
 * for, with the settings `ownedPipelineAuthority` lets it keep.
 *
 * The workflow assistant's update in a turn the person started
 * (`agentAuthor: null`) is the person's. It clears an author that names a
 * workflow assistant chat, and keeps another agent's, as a person's own
 * Trigger tab edit keeps it (CAN-5782): only their workflow save takes an
 * agent's runs over. An author that changed before the write lands is
 * refused, never cleared or kept by mistake.
 */
export async function updateAutomationForAgent(
  request: AutomationUpdateRequest,
  agentWriter: AgentUpdateWriter,
  service: AutomationsService = getAutomationsService(),
): Promise<AutomationMutationResponse> {
  // An agent may bind or clear `artifactRepublish` itself (CAN-8019,
  // amended 2026-12-11).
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
  // As the person's Trigger tab edit does: another agent's converted
  // schedule regenerates its workflow only when the edit sends an action,
  // so a rename or a new time keeps its workflow and the grant bound to it.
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

/**
 * CAN-9953: the person takes back what a Bot changed without a card. Written
 * as the Bot's own update, so the routine keeps its agent author and the
 * limits on its runs, which a person's save would lift; the history names
 * the person, and the per-Bot limit on an agent's writes doesn't apply.
 */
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

async function updateAutomationAs(
  request: AutomationUpdateRequest,
  writer: UpdateWriter & Pick<AgentUpdateWriter, 'authorizeNative'>,
  service: AutomationsService,
): Promise<AutomationMutationResponse> {
  // What the agent may see: its caller's context, not the selected one.
  const snapshot = writer.callerContext
    ? await service.listForContext(writer.callerContext)
    : await service.list();
  const stored = snapshot.activities.find((entry) => entry.id === request.id);
  // The update makes the agent its author, or keeps one, so the target it
  // keeps, when it sends none, must declare `dispatch` too. A person's write
  // through the workflow assistant that clears the author takes the
  // person's trigger rules instead.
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
    // A native action the edit made convertible runs only as its workflow
    // (deferred item 2), so it converts, as an agent's create does.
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
  // CAN-5782: while other schedules share the pipeline, a chat action would
  // regenerate the steps they run. An update without one is applied as sent,
  // never derived from the pipeline, so it rewrites nothing there.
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
  // A chat action would overwrite or delete a workflow changed by hand.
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
  // CAN-5479: the plugins and Orchestrator model the automation has, which an
  // agent's write keeps: its native grant's, and only while the workflow is
  // the one it was given for (CAN-9959), never what an agent put in its
  // pipeline. Its approval mode is the action's own and needs no grant.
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
    // A pipeline action, or a workflow changed by hand: updated as sent.
    const updated = await writeUpdate(request, writer, service);
    if (
      updated.ok &&
      updated.activity &&
      ownedPipelineId(updated.activity) !== owned
    )
      await deleteOwnedPipeline(stored, current?.info.revision ?? null);
    return updated;
  }
  // A chat action read from the workflow stands for the action read above;
  // a write since then must not be overwritten with it.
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
  // What the agent may write as the native action, checked inside the queued
  // write: its own access, which the converted action didn't need.
  const { authorizeNative } = writer;
  const nativeWriter: UpdateWriter = authorizeNative
    ? {
        ...guarded,
        authorize: async (fresh: ScheduledActivity): Promise<boolean> =>
          (guarded.authorize ? await guarded.authorize(fresh) : true) &&
          authorizeNative(chat),
      }
    : guarded;
  // Its grant is re-minted for the new revision. An agent's change of
  // authority is re-minted too, as its create would mint it, once the agent
  // may write that native action, so the automation stays a workflow.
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
  // D11 would refuse its converted runs: back to the native action, if the
  // agent may write that.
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
