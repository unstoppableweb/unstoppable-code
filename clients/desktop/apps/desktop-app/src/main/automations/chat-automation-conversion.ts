import { isDeepStrictEqual } from 'node:util';
import type { WorkflowProvenanceAuthor } from '@canopy/protocol/pipelines';
import { workflowAuthorForAgentChat } from '../lib/workflow-provenance-author';
import { CONVERSION_SCHEDULE_AUTHOR } from './schedule-provenance';
import {
  PIPELINE_GRANTS,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import { serializeWorkspaceContext } from '@canopy/protocol/workspace-context';
import type {
  SharedAutomationTargetRequirement,
  TargetContext,
} from '@canopy/protocol/automations';
import {
  chatAutomationToPipeline,
  chatAutomationTriggers,
  type ChatAutomationTrigger,
  convertibleChatAutomation,
  type ChatAutomationAction,
  type ChatAutomationConversionRefusal,
} from '@canopy/desktop-shared/lib/chat-automation-conversion';
import type {
  Pipeline,
  PipelineData,
  PipelinePluginCollectionPreference,
  PipelinePreferenceLocator,
} from '@canopy/execution-engine/types/pipeline';
import {
  deletePipelinePluginCollectionPreferences,
  loadPipelinePluginCollectionPreferences,
  savePipelinePluginCollectionPreferences,
} from '@canopy/execution-engine/node/pipelines/plugin-collection-store';
import {
  type AutomationAction,
  type ScheduledActivity,
} from '@canopy/desktop-shared/types';
import {
  APP_ADVISOR_BOT_ID,
  isBotProjectId,
  projectIdForBotId,
} from '@canopy/protocol/chat-targets';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import { resolveCoworkWorkspaceId } from '../lib/cowork-migration-map';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { isCoworkWorkspace } from '../lib/workspace-registry';
import {
  chatPluginDefaultsPatch,
  nativeGrantPatch,
  readUserPipelineMetadata,
  type PipelineNativeGrant,
} from '../pipelines/pipeline-local-metadata-store';
import {
  metadataUpdateLanded,
  updateUserPipelineMetadata,
} from '../pipelines/pipeline-local-metadata-client';
import { getStoredPipelineBySource } from '../pipelines/pipeline-service';
import {
  restorePersonApproval,
  stampPersonApproval,
} from '../pipelines/pipeline-person-approval';
import { withPipelineScheduleGuard } from '../pipelines/pipeline-schedule-guard';
import { automationSendCaller } from './automation-send';
import { chatPluginPortability } from './chat-plugin-portability';
import { isReviewHeld } from '@canopy/core-runtime/node/bots/share/review-hold';
import { personsWorkflowHash } from './schedule-person-author';
import {
  nativeGrantAuthority,
  nativeGrantContentHash,
} from './chat-automation-native-grant';

export type OwnedChatConversionFailure =
  | OwnedChatConversionRefusal
  | 'pipeline_save'
  | 'owner_not_recorded'
  | 'settings_not_recorded'
  | 'plugins_not_recorded';

export class OwnedChatConversionError extends Error {
  readonly reason: OwnedChatConversionFailure;

  constructor(reason: OwnedChatConversionFailure, message: string) {
    super(message);
    this.name = 'OwnedChatConversionError';
    this.reason = reason;
  }
}

export const AUTOMATION_PIPELINE_CALLER: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-main-automations',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'desktop',
  grants: [PIPELINE_GRANTS.write],
};

function actionTarget(action: ChatAutomationAction): {
  projectId: string;
  worktreeId?: string;
} {
  switch (action.type) {
    case 'worktree_prompt':
      return { projectId: action.workspaceId };
    case 'standalone_prompt':
      return { projectId: action.chatProjectId };
    case 'app_advisor_prompt':
      return {
        projectId: projectIdForBotId(action.botId ?? APP_ADVISOR_BOT_ID),
      };
    case 'worktree_session_prompt':
      return { projectId: action.workspaceId, worktreeId: action.worktreeId };
  }
}

function impliedTargetContext(action: ChatAutomationAction): TargetContext {
  switch (action.type) {
    case 'worktree_prompt':
      return 'worktree';
    case 'standalone_prompt':
      return 'cowork';
    case 'app_advisor_prompt':
      return 'app_advisor';
    case 'worktree_session_prompt':
      return isBotProjectId(action.workspaceId)
        ? 'app_advisor'
        : isCoworkWorkspace(action.workspaceId)
          ? 'cowork'
          : 'worktree';
  }
}

export function impliedChatTargetRequirement(
  action: ChatAutomationAction,
): SharedAutomationTargetRequirement {
  return { contexts: [impliedTargetContext(action)] };
}

export type OwnedChatConversionRefusal =
  | ChatAutomationConversionRefusal
  | 'target_requirement';

export function ownedChatConversionRefusal(
  activity: ScheduledActivity,
): OwnedChatConversionRefusal | undefined {
  const { action, targetRequirement } = activity;
  const verdict = convertibleChatAutomation(activity);
  if (!verdict.convertible) return verdict.reason;
  if (targetRequirement === undefined) return undefined;
  if (
    action.type !== 'worktree_prompt' &&
    action.type !== 'standalone_prompt' &&
    action.type !== 'app_advisor_prompt' &&
    action.type !== 'worktree_session_prompt'
  )
    return 'not_a_chat_action';
  const [context, ...rest] = targetRequirement.contexts;
  return rest.length === 0 && context === impliedTargetContext(action)
    ? undefined
    : 'target_requirement';
}

export function convertsToOwnedChatPipeline(
  activity: ScheduledActivity,
): boolean {
  return (
    !isReviewHeld(activity) &&
    ownedChatConversionRefusal(activity) === undefined
  );
}

async function conversionOwner(
  activity: ScheduledActivity,
  action: ChatAutomationAction,
): Promise<string> {
  const caller = await automationSendCaller(activity, actionTarget(action));
  return serializeWorkspaceContext(caller.source.owner);
}

export interface OwnedPipelineReplacement {
  action: AutomationAction;
  executionContext: string;
  workflowHash?: string;
  rollback: () => Promise<void>;
}

export interface OwnedPipelineInPlace {
  pipelineId: string;
  previous: PipelineData;
  provenance?: WorkflowProvenanceAuthor;
  withholdGrant?: boolean;
}

function withResolvedCoworkProject(
  activity: ScheduledActivity,
): ScheduledActivity {
  const { action } = activity;
  if (action.type !== 'standalone_prompt') return activity;
  const chatProjectId = resolveCoworkWorkspaceId(action.chatProjectId);
  return chatProjectId === action.chatProjectId
    ? activity
    : { ...activity, action: { ...action, chatProjectId } };
}

function storedRevisionContent(
  pipelineId: string,
  revision: number | undefined,
): { revision: number; content: Pipeline } | undefined {
  if (revision === undefined) return undefined;
  try {
    const stored = getStoredPipelineBySource('user', pipelineId);
    return stored.success &&
      stored.data &&
      stored.data.info.revision === revision
      ? { revision, content: stored.data.content }
      : undefined;
  } catch {
    return undefined;
  }
}

function restoredGrant(
  previous: PipelineNativeGrant | undefined,
  loadedRevision: number | undefined,
  restoredRevision: number | undefined,
  pipelineId: string,
): PipelineNativeGrant | null {
  if (previous === undefined) return null;
  if (previous.pipelineRevision !== loadedRevision) return previous;
  const restored = storedRevisionContent(pipelineId, restoredRevision);
  return restored !== undefined &&
    nativeGrantContentHash(restored.content) === previous.contentHash
    ? { ...previous, pipelineRevision: restored.revision }
    : previous;
}

type ChatAutomationPipeline = ReturnType<typeof chatAutomationToPipeline>;

function ownedPipelineAction(
  pipelineId: string,
  { pipeline, inputs, modelAliasPreferences }: ChatAutomationPipeline,
): AutomationAction {
  return {
    type: 'worktree_pipeline',
    target: { kind: 'global' },
    pipelineId,
    pipelineSource: 'user',
    pipelineName: pipeline.name,
    inputs,
    ...(modelAliasPreferences ? { modelAliasPreferences } : {}),
  };
}

function userPipelineLocator(pipelineId: string): PipelinePreferenceLocator {
  return { type: 'stored', source: 'user', value: pipelineId };
}

async function writePluginPreferences(
  pipelineId: string,
  preferences: Record<string, PipelinePluginCollectionPreference> | undefined,
): Promise<void> {
  const locator = userPipelineLocator(pipelineId);
  if (preferences !== undefined && Object.keys(preferences).length > 0) {
    await savePipelinePluginCollectionPreferences(
      locator,
      preferences,
      'electron_main',
    );
    return;
  }
  if (Object.keys(loadPipelinePluginCollectionPreferences(locator)).length > 0)
    await deletePipelinePluginCollectionPreferences(locator, 'electron_main');
}

export function regeneratedOwnedChatAction(
  stored: ScheduledActivity,
  pipelineId: string,
): AutomationAction {
  return ownedPipelineAction(
    pipelineId,
    chatAutomationToPipeline(withResolvedCoworkProject(stored)),
  );
}

const INSTALLED_COPY_TRIGGERS: readonly ChatAutomationTrigger[] = ['dispatch'];

export function saveOwnedChatPipeline(
  stored: ScheduledActivity,
  inPlace?: OwnedPipelineInPlace,
  provenance?: WorkflowProvenanceAuthor,
): Promise<OwnedPipelineReplacement> {
  return inPlace
    ? withPipelineScheduleGuard(inPlace.pipelineId, () =>
        saveOwnedChatPipelineUnguarded(stored, inPlace),
      )
    : saveOwnedChatPipelineUnguarded(stored, undefined, provenance);
}

async function saveOwnedChatPipelineUnguarded(
  stored: ScheduledActivity,
  inPlace?: OwnedPipelineInPlace,
  provenance?: WorkflowProvenanceAuthor,
): Promise<OwnedPipelineReplacement> {
  const activity = withResolvedCoworkProject(stored);
  const verdict = convertibleChatAutomation(activity);
  if (!verdict.convertible)
    throw new OwnedChatConversionError(
      verdict.reason,
      `This schedule can't convert (${verdict.reason}).`,
    );
  if (!convertsToOwnedChatPipeline(activity))
    throw new OwnedChatConversionError(
      'target_requirement',
      "This schedule can't convert (target_requirement).",
    );
  const { action } = activity;
  if (
    action.type !== 'worktree_prompt' &&
    action.type !== 'standalone_prompt' &&
    action.type !== 'app_advisor_prompt' &&
    action.type !== 'worktree_session_prompt'
  )
    throw new OwnedChatConversionError(
      'not_a_chat_action',
      "This schedule can't convert (not_a_chat_action).",
    );
  const triggers = inPlace
    ? chatAutomationTriggers(inPlace.previous.content)
    : activity.installedFrom !== undefined
      ? INSTALLED_COPY_TRIGGERS
      : undefined;
  const converted = chatAutomationToPipeline(activity, {
    portable: await chatPluginPortability(action.pluginSelections),
    ...(triggers !== undefined ? { triggers } : {}),
  });
  const { pipeline } = converted;
  const owner = await conversionOwner(activity, action);
  const authority = nativeGrantAuthority(action);
  const previousMetadata = inPlace
    ? await readUserPipelineMetadata(inPlace.pipelineId)
    : undefined;
  if (inPlace && !previousMetadata)
    throw new OwnedChatConversionError(
      'owner_not_recorded',
      'The workflow’s owner could not be recorded.',
    );
  const previousPreferences = inPlace
    ? loadPipelinePluginCollectionPreferences(
        userPipelineLocator(inPlace.pipelineId),
      )
    : undefined;
  const { saveUserPipeline, deleteUserPipeline } =
    await import('../canopy-runtime/pipeline-definition-dispatch');
  const saved = await saveUserPipeline(
    {
      ...(inPlace
        ? {
            id: inPlace.pipelineId,
            expectedRevision: inPlace.previous.info.revision ?? 0,
          }
        : {}),
      name: pipeline.name,
      description: '',
      icon: '',
      content: pipeline,
      ...(inPlace
        ? {}
        : { owner: { owner, agentAuthor: activity.agentAuthor ?? null } }),
    },
    AUTOMATION_PIPELINE_CALLER,
    {
      author: activity.agentAuthor ?? null,
      owner,
      provenance:
        inPlace?.provenance ??
        provenance ??
        (activity.agentAuthor
          ? workflowAuthorForAgentChat(activity.agentAuthor.chat)
          : CONVERSION_SCHEDULE_AUTHOR),
    },
  );
  if (!saved.success || !saved.data)
    throw new OwnedChatConversionError(
      saved.markerRefused ? 'owner_not_recorded' : 'pipeline_save',
      saved.error ?? 'The workflow could not be saved.',
    );
  const pipelineId = saved.data.id;
  const savedRevision = saved.data.revision;
  const savedWorkflow = storedRevisionContent(pipelineId, savedRevision);
  const restoreUnderGuard = async (): Promise<void> => {
    if (!inPlace) {
      const removed = await deleteUserPipeline(
        pipelineId,
        savedRevision,
        AUTOMATION_PIPELINE_CALLER,
      );
      if (!removed.success && !removed.revisionRefused)
        throw new Error(removed.error ?? 'The workflow could not be removed.');
      return;
    }
    const { info, content, rawContent } = inPlace.previous;
    const previousAuthor = previousMetadata?.agentAuthor;
    const restored = await saveUserPipeline(
      {
        id: pipelineId,
        expectedRevision: savedRevision,
        name: info.name,
        description: info.description ?? '',
        icon: info.icon ?? '',
        content,
        rawContent,
      },
      AUTOMATION_PIPELINE_CALLER,
      {
        author: previousAuthor ?? null,
        owner: previousMetadata?.owner,
        preservePending: previousMetadata?.markerWritePending,
        restoreProvenance: { log: previousMetadata?.workflowProvenance },
      },
    );
    if (restored.revisionRefused) return;
    if (!restored.success || !restored.data)
      throw new Error(
        restored.error ?? 'The previous workflow could not be restored.',
      );
    const revision = restored.data.revision;
    const metadata = await updateUserPipelineMetadata(
      pipelineId,
      [
        ...(previousMetadata?.owner !== undefined
          ? [{ kind: 'owner' as const, owner: previousMetadata.owner }]
          : []),
        nativeGrantPatch(
          restoredGrant(
            previousMetadata?.nativeGrant,
            info.revision,
            revision,
            pipelineId,
          ),
        ),
        chatPluginDefaultsPatch(previousMetadata?.chatPluginDefaults ?? null),
      ],
      revision,
    );
    if (metadata.outcome === 'newer_revision') return;
    if (!metadataUpdateLanded(metadata))
      throw new Error(
        'The previous workflow’s settings could not be restored.',
      );
    await restorePersonApproval(
      pipelineId,
      previousMetadata?.personApprovedDigest,
      restored.data?.revision,
    );
    try {
      await writePluginPreferences(pipelineId, previousPreferences);
    } catch (error) {
      logMainProcessWarn('Could not restore a workflow’s plugin preferences', {
        operation: 'restore-owned-pipeline',
        errorType: error instanceof Error ? error.name : typeof error,
      });
    }
  };
  const rollback = (): Promise<void> =>
    withPipelineScheduleGuard(pipelineId, restoreUnderGuard);
  try {
    let grant: PipelineNativeGrant | null = null;
    if (authority !== undefined && inPlace?.withholdGrant !== true) {
      const written = storedRevisionContent(pipelineId, savedRevision);
      if (written === undefined && activity.agentAuthor !== undefined)
        throw new OwnedChatConversionError(
          'settings_not_recorded',
          'The workflow’s settings could not be recorded.',
        );
      if (written !== undefined)
        grant = {
          automationId: activity.id,
          pipelineRevision: written.revision,
          contentHash: nativeGrantContentHash(written.content),
          ...authority,
        };
    }
    const metadata = await updateUserPipelineMetadata(
      pipelineId,
      [
        { kind: 'owner', owner },
        { kind: 'ownerAutomation', automationId: activity.id },
        nativeGrantPatch(grant),
        chatPluginDefaultsPatch(converted.pluginDefaults ?? null),
      ],
      savedRevision,
    );
    if (!metadataUpdateLanded(metadata))
      throw new OwnedChatConversionError(
        'owner_not_recorded',
        'The workflow’s owner could not be recorded.',
      );
    await writePluginPreferences(
      pipelineId,
      converted.pluginCollectionPreferences,
    );
    const recorded = await readUserPipelineMetadata(pipelineId);
    if (
      !recorded ||
      recorded.owner !== owner ||
      recorded.ownerAutomationId !== activity.id ||
      (activity.agentAuthor !== undefined && recorded.agentAuthor === undefined)
    )
      throw new OwnedChatConversionError(
        'owner_not_recorded',
        'The workflow’s owner could not be recorded.',
      );
    if (!isDeepStrictEqual(recorded.nativeGrant ?? null, grant))
      throw new OwnedChatConversionError(
        'settings_not_recorded',
        'The workflow’s settings could not be recorded.',
      );
    if (
      !isDeepStrictEqual(
        recorded.chatPluginDefaults ?? null,
        converted.pluginDefaults ?? null,
      )
    )
      throw new OwnedChatConversionError(
        'plugins_not_recorded',
        'The workflow’s plugins could not be recorded.',
      );
    if (activity.agentAuthor === undefined && savedRevision !== undefined)
      await withPipelineScheduleGuard(pipelineId, () =>
        stampPersonApproval(pipelineId, savedRevision),
      );
  } catch (error) {
    try {
      await rollback();
    } catch (rollbackError) {
      logMainProcessWarn('Could not restore the previous workflow', {
        operation: 'restore-owned-pipeline',
        pipelineId,
        errorType:
          rollbackError instanceof Error
            ? rollbackError.name
            : typeof rollbackError,
      });
      const message = error instanceof Error ? error.message : String(error);
      const reported = `${message} and the previous workflow could not be restored`;
      throw error instanceof OwnedChatConversionError
        ? new OwnedChatConversionError(error.reason, reported)
        : new Error(reported);
    }
    throw error;
  }
  return {
    action: ownedPipelineAction(pipelineId, converted),
    executionContext: owner,
    ...(savedWorkflow && {
      workflowHash: personsWorkflowHash(savedWorkflow.content),
    }),
    rollback,
  };
}
