import type { WorkflowProvenanceAuthor } from '@canopy/protocol/pipelines';
import { isWorkflowOnlyTriggerTypes } from '@canopy/desktop-shared/lib/schedule-run-event';
import {
  scheduleApprovalFacts,
  userPipelineContentHash,
} from '../pipelines/pipeline-person-approval';
import {
  browserStepApprovalFacts,
  browserStepSites,
  isInstalledForBrowserSteps,
} from '../pipelines/pipeline-browser-step-approval';
import type {
  AutomationAction,
  ScheduledActivity,
} from '@canopy/desktop-shared/types';
import type { PipelineAgentAuthor } from '@canopy/execution-engine/types/pipeline';
import {
  loadPipelinePluginCollectionPreferences,
  savePipelinePluginCollectionPreferences,
} from '@canopy/execution-engine/node/pipelines/plugin-collection-store';
import { inspectStoredPipelineDocument } from '@canopy/execution-engine/pipelines/store';
import type {
  PipelineAgentTakeoverFacts,
  PipelineInfo,
  PipelinePackageRef,
  PipelineSavedContentFacts,
  PipelineWorkflowPageInfo,
  WorkflowScheduleValues,
  PipelineDistributionMode,
} from '@canopy/protocol/pipelines';
import { resolveChildPipelineRef } from '@canopy/desktop-shared/node/pipelines/child-pipeline-ref';
import { logMainProcessError } from '../lib/main-process-logging';
import { isRecord } from '../lib/type-guards';
import { runAgentAuthor } from '../lib/workflow-assistant-authorship';
import {
  getStoredPipelineBySource,
  readStoredPipelineRevision,
} from '../pipelines/pipeline-service';
import {
  markUserPipelineAgentHidden,
  markUserPipelineWorkflowPage,
  personTakeoverHolds,
  pipelineMarkerRefusalMessage,
  readPipelineLocalMetadata,
  readUserPipelineMetadata,
  releaseUserPipelineOwnerAutomation,
  setUserPipelineOwnerAutomation,
  userPipelineLocalMetadataSnapshot,
  type PipelineLocalMetadata,
} from '../pipelines/pipeline-local-metadata-store';
import {
  grantsAuthority,
  type OwnedPipelineFacts,
} from './chat-automation-native-grant';
import {
  runsAsAuthor,
  workflowScheduleFacts,
  type HeldWorkflowDelete,
} from '@canopy/core-runtime/node/automation/workflow-schedule-facts';
import { ownsOrchestratorPromptPipeline } from './owned-pipeline';
import { firesLocally } from './cloud-schedules';
import { isSharedBotWorkflowId } from '@canopy/core-runtime/node/bots/share/review-hold';

export { usesInputOnlyInRunScripts } from '@canopy/core-runtime/node/automation/workflow-schedule-facts';

type PipelineAction = Extract<AutomationAction, { type: 'worktree_pipeline' }>;

const scheduleFacts = workflowScheduleFacts({
  metadataOf: (pipelineId) => userPipelineMetadata(pipelineId),
  hasStoredUserPipeline: (pipelineId) =>
    readStoredPipelineRevision(pipelineId)?.source === 'user',
});

export function relatedScheduleHoldScope(
  activities: readonly ScheduledActivity[],
  activity: ScheduledActivity,
): { scheduleIds: string[]; pipelineIds: string[] } {
  return scheduleFacts.relatedScheduleHoldScope(activities, activity);
}

export const AGENT_SCHEDULE_REFUSED =
  "Agents can't add schedules to a workflow someone installed or another agent created.";

export const WORKFLOW_DELETE_RUNNING =
  'A schedule is running. Delete the workflow after the run finishes.';

export const WORKFLOW_DELETE_FAILED =
  "Couldn't delete this workflow. Nothing was deleted; try again.";

export const KEEP_PIPELINE_REFUSED =
  "This workflow can't stay without its schedule. Delete the workflow instead.";

export function possibleStoredSchedulePipelineId(
  activity: Pick<ScheduledActivity, 'action'>,
): string | undefined {
  const { action } = activity;
  return action.type === 'worktree_pipeline' &&
    (action.pipelineSource === undefined || action.pipelineSource === 'user')
    ? action.pipelineId
    : undefined;
}

export function scheduledUserPipelineId(
  activity: Pick<ScheduledActivity, 'action'>,
): string | undefined {
  return scheduleFacts.scheduledUserPipelineId(activity);
}

export function surelyRunsUserPipeline(
  activity: Pick<ScheduledActivity, 'action'>,
  pipelineId: string,
): boolean {
  const { action } = activity;
  if (action.type !== 'worktree_pipeline' || action.pipelineId !== pipelineId)
    return false;
  if (action.pipelineSource !== undefined)
    return action.pipelineSource === 'user';
  return (
    action.target?.kind === 'global' ||
    (action.target === undefined && action.workspaceId === undefined)
  );
}

export function userPipelineMetadata(
  pipelineId: string,
): PipelineLocalMetadata {
  return readPipelineLocalMetadata({
    type: 'stored',
    source: 'user',
    value: pipelineId,
  });
}

export function ownedPipelineFacts(
  pipelineId: string,
  content: OwnedPipelineFacts['content'],
): OwnedPipelineFacts {
  return {
    metadata: userPipelineMetadata(pipelineId),
    content,
    writerKnown: pipelineMarkerRefusalMessage(pipelineId) === undefined,
  };
}

export function scheduleRunAgentAuthor(
  activity: Pick<ScheduledActivity, 'action' | 'agentAuthor'>,
): PipelineAgentAuthor | undefined {
  const author = runAgentAuthor(activity.agentAuthor);
  if (author === undefined) return undefined;
  const pipelineId = scheduledUserPipelineId(activity);
  if (pipelineId === undefined) return author;
  const metadata = userPipelineMetadata(pipelineId);
  if (metadata.agentAuthor !== undefined) return author;
  const personAt = Date.parse(metadata.personAuthoredAt ?? '');
  const agentAt = Date.parse(author.recordedAt);
  return Number.isFinite(personAt) &&
    Number.isFinite(agentAt) &&
    personAt > agentAt
    ? undefined
    : author;
}

export interface SchedulePersonTakeover {
  pipelineId: string;
  personAuthoredAt: string;
  agent: PipelineAgentAuthor;
}

export function schedulePersonTakeoverHolds(
  activity: Pick<ScheduledActivity, 'action' | 'agentAuthor'>,
): boolean {
  const takeover = schedulePersonTakeover(activity);
  if (takeover === undefined) return false;
  const contentHash = userPipelineContentHash(takeover.pipelineId);
  return (
    contentHash !== null &&
    personTakeoverHolds(
      takeover.pipelineId,
      takeover.personAuthoredAt,
      contentHash,
    )
  );
}

export function schedulePersonTakeover(
  activity: Pick<ScheduledActivity, 'action' | 'agentAuthor'>,
): SchedulePersonTakeover | undefined {
  const agent = runAgentAuthor(activity.agentAuthor);
  if (agent === undefined || scheduleRunAgentAuthor(activity) !== undefined)
    return undefined;
  const pipelineId = scheduledUserPipelineId(activity);
  const personAuthoredAt =
    pipelineId === undefined
      ? undefined
      : userPipelineMetadata(pipelineId).personAuthoredAt;
  return pipelineId === undefined || personAuthoredAt === undefined
    ? undefined
    : { pipelineId, personAuthoredAt, agent };
}

export function targetsAgentHiddenPipeline(
  activity: Pick<ScheduledActivity, 'action'>,
): boolean {
  const pipelineId = scheduledUserPipelineId(activity);
  return (
    pipelineId !== undefined &&
    userPipelineMetadata(pipelineId).agentHidden === true
  );
}

export function pipelineSchedules(
  activities: readonly ScheduledActivity[],
  pipelineId: string,
): ScheduledActivity[] {
  return scheduleFacts.pipelineSchedules(activities, pipelineId);
}

export function reviewHeldWorkflowRefusal(
  activities: readonly ScheduledActivity[],
  pipelineId: string,
): string | undefined {
  return scheduleFacts.reviewHeldWorkflowRefusal(activities, pipelineId);
}

export async function storedReviewHoldRefusal(
  pipelineId: string,
): Promise<string | undefined> {
  return isSharedBotWorkflowId(pipelineId)
    ? reviewHeldWorkflowRefusal(await storedActivities(), pipelineId)
    : undefined;
}

export function heldWorkflowDelete(
  activities: readonly ScheduledActivity[],
  activity: ScheduledActivity,
  keepPipeline: boolean,
): HeldWorkflowDelete | undefined {
  return scheduleFacts.heldWorkflowDelete(
    activities,
    activity,
    keepPipeline,
    (pipelineId) => inspectStoredPipelineDocument(pipelineId).kind,
  );
}

export function pipelineOwnerRecord(
  activities: readonly ScheduledActivity[],
  pipelineId: string,
  metadata: PipelineLocalMetadata = userPipelineMetadata(pipelineId),
): ScheduledActivity | undefined {
  return scheduleFacts.pipelineOwnerRecord(activities, pipelineId, metadata);
}

export function isAgentGrantedPipeline(
  metadata: PipelineLocalMetadata,
): boolean {
  return (
    metadata.agentAuthor !== undefined && grantsAuthority(metadata.nativeGrant)
  );
}

export function installedPipelineOwner(
  activities: readonly ScheduledActivity[],
  pipelineId: string,
  metadata: PipelineLocalMetadata = userPipelineMetadata(pipelineId),
): ScheduledActivity | undefined {
  return scheduleFacts.installedPipelineOwner(activities, pipelineId, metadata);
}

export function addedScheduleRefusal(
  activities: readonly ScheduledActivity[],
  pipelineId: string,
  author: PipelineAgentAuthor | undefined,
): string | undefined {
  const held = reviewHeldWorkflowRefusal(activities, pipelineId);
  if (held !== undefined) return held;
  if (author === undefined) return undefined;
  const metadata = userPipelineMetadata(pipelineId);
  if (
    isAgentGrantedPipeline(metadata) &&
    !runsAsAuthor(author, metadata.agentAuthor)
  )
    return AGENT_SCHEDULE_REFUSED;
  const installed = installedPipelineOwner(activities, pipelineId, metadata);
  if (installed !== undefined && !runsAsAuthor(author, installed.agentAuthor))
    return AGENT_SCHEDULE_REFUSED;
  return undefined;
}

export function inheritedInstallOwner(
  activities: readonly ScheduledActivity[],
  activity: Pick<ScheduledActivity, 'id' | 'action'>,
): ScheduledActivity | undefined {
  return scheduleFacts.inheritedInstallOwner(activities, activity);
}

export interface ScheduleInstall {
  holder: ScheduledActivity;
  required: PipelinePackageRef;
}

export function scheduleInstall(
  activities: readonly ScheduledActivity[],
  activity: ScheduledActivity,
): ScheduleInstall | undefined {
  const holder = scheduleFacts.scheduleInstallHolder(activities, activity);
  const required = holder?.installedFrom?.capabilityPackage;
  return holder !== undefined && required !== undefined
    ? { holder, required }
    : undefined;
}

export function installSuccessor(
  activities: readonly ScheduledActivity[],
  owner: ScheduledActivity,
  pipelineId: string,
): ScheduledActivity | undefined {
  if (installedPipelineOwner(activities, pipelineId)?.id !== owner.id)
    return undefined;
  return pipelineSchedules(activities, pipelineId).find(
    (activity) =>
      activity.id !== owner.id &&
      activity.installedFrom === undefined &&
      runsAsAuthor(activity.agentAuthor, owner.agentAuthor),
  );
}

export async function hideOrchestratorPipelineForSchedule(
  activities: readonly ScheduledActivity[],
  pipelineId: string,
): Promise<boolean> {
  const metadata = await readUserPipelineMetadata(pipelineId, 'ownership');
  if (!metadata) return false;
  if (metadata.agentHidden === true) return true;
  const owner = pipelineOwnerRecord(activities, pipelineId, metadata);
  if (owner === undefined || !ownsOrchestratorPromptPipeline(owner, metadata))
    return true;
  return markUserPipelineAgentHidden(pipelineId);
}

export const INSTALLED_OWNER_RETARGET_REFUSED =
  "This schedule holds what the workflow was installed with, so it can't run another workflow. Remove it from the workflow's page instead.";

export interface InstallHandoff {
  undo: () => Promise<void>;
}

export async function handOffInstall(
  owner: Pick<ScheduledActivity, 'id'>,
  successor: Pick<ScheduledActivity, 'id'>,
  pipelineId: string,
): Promise<InstallHandoff | undefined> {
  const [
    {
      copyAutomationCapabilityPackageInstall,
      removeAutomationCapabilityPackageInstall,
    },
    { bindResourceInstallLocalId },
  ] = await Promise.all([
    import('../pipelines/pipeline-package-service'),
    import('../lib/resource-install-context'),
  ]);
  const dropCopy = (): Promise<void> =>
    removeAutomationCapabilityPackageInstall(successor.id).catch(
      () => undefined,
    );
  if (!(await copyAutomationCapabilityPackageInstall(owner.id, successor.id))) {
    await dropCopy();
    return undefined;
  }
  try {
    await bindResourceInstallLocalId('automations', owner.id, successor.id);
  } catch {
    await dropCopy();
    return undefined;
  }
  await setUserPipelineOwnerAutomation(pipelineId, successor.id);
  const undo = async (): Promise<void> => {
    await setUserPipelineOwnerAutomation(pipelineId, owner.id);
    await dropCopy();
  };
  if (
    (await readUserPipelineMetadata(pipelineId, 'ownership'))
      ?.ownerAutomationId !== successor.id
  ) {
    await undo();
    return undefined;
  }
  return { undo };
}

export async function markSharedWorkflowPage(
  activities: readonly ScheduledActivity[],
  pipelineId: string,
): Promise<void> {
  if (pipelineSchedules(activities, pipelineId).length > 1)
    await markUserPipelineWorkflowPage(pipelineId);
}

export async function claimInstalledPipeline(
  activities: readonly ScheduledActivity[],
  activity: ScheduledActivity,
): Promise<boolean> {
  const { action } = activity;
  if (
    action.type !== 'worktree_pipeline' ||
    action.pipelineSource !== 'user' ||
    activity.installedFrom?.bundledPipelineLocalId !== action.pipelineId
  )
    return false;
  return (
    (await claimPipelineForSchedule(
      activities,
      activity,
      action.pipelineId,
    )) === 'claimed'
  );
}

function pipelineClaimSettled(
  activities: readonly ScheduledActivity[],
  activity: ScheduledActivity,
  pipelineId: string,
  metadata: PipelineLocalMetadata,
): boolean {
  const { action } = activity;
  if (
    action.type !== 'worktree_pipeline' ||
    action.pipelineSource !== 'user' ||
    action.pipelineId !== pipelineId
  )
    return true;
  return (
    metadata.ownerAutomationId === activity.id ||
    metadata.workflowPage === true ||
    metadata.agentHidden === true ||
    pipelineOwnerRecord(activities, pipelineId, metadata) !== undefined ||
    activities.some(
      (other) =>
        other.id !== activity.id &&
        other.action.type === 'worktree_pipeline' &&
        other.action.pipelineId === pipelineId &&
        (other.action.pipelineSource === undefined ||
          other.action.pipelineSource === 'user'),
    ) ||
    !getStoredPipelineBySource('user', pipelineId).success
  );
}

export async function claimPipelineForSchedule(
  activities: readonly ScheduledActivity[],
  activity: ScheduledActivity,
  pipelineId: string,
): Promise<'claimed' | 'settled' | 'failed'> {
  const metadata = await readUserPipelineMetadata(pipelineId, 'ownership');
  if (!metadata) return 'failed';
  if (pipelineClaimSettled(activities, activity, pipelineId, metadata))
    return 'settled';
  await setUserPipelineOwnerAutomation(pipelineId, activity.id);
  const recorded = await readUserPipelineMetadata(pipelineId, 'ownership');
  return recorded?.ownerAutomationId === activity.id ? 'claimed' : 'failed';
}

export function reconcileInstalledPipelineOwner(
  activities: readonly ScheduledActivity[],
  activity: ScheduledActivity,
): Promise<boolean> {
  return claimInstalledPipeline(activities, activity);
}

export function bundledPackageHolder(
  activities: readonly ScheduledActivity[],
  activity: ScheduledActivity,
): ScheduledActivity | undefined {
  return scheduleFacts.bundledPackageHolder(activities, activity);
}

export function isSharedByOtherSchedules(
  activities: readonly ScheduledActivity[],
  owner: Pick<ScheduledActivity, 'id'>,
  pipelineId: string,
): boolean {
  return scheduleFacts.isSharedByOtherSchedules(activities, owner, pipelineId);
}

export function scheduleValuesOf(
  action: PipelineAction,
): WorkflowScheduleValues {
  return {
    ...(action.inputs !== undefined ? { inputs: { ...action.inputs } } : {}),
    ...(action.target !== undefined
      ? { target: structuredClone(action.target) }
      : {}),
    ...(action.workspaceId !== undefined
      ? { workspaceId: action.workspaceId }
      : {}),
    ...(action.repoId !== undefined ? { repoId: action.repoId } : {}),
    ...(action.modelAliasPreferences !== undefined
      ? { modelAliasPreferences: structuredClone(action.modelAliasPreferences) }
      : {}),
    ...(action.pluginCollectionPreferences !== undefined
      ? {
          pluginCollectionPreferences: structuredClone(
            action.pluginCollectionPreferences,
          ),
        }
      : {}),
  };
}

export function releaseOwnedPipeline(
  owner: Pick<ScheduledActivity, 'id' | 'action'>,
  pipelineId: string,
  lastScheduleValues?: WorkflowScheduleValues,
): Promise<boolean> {
  return releaseUserPipelineOwnerAutomation(pipelineId, {
    agentHidden: ownsOrchestratorPromptPipeline(owner),
    ...(lastScheduleValues ? { lastScheduleValues } : {}),
  });
}

export const WORKFLOW_RELEASE_FAILED =
  "This workflow's schedules couldn't be updated. Try again.";

export interface OwnedPipelineRelease {
  release: () => Promise<boolean>;
  restore: () => Promise<void>;
}

export function sharedPipelineRelease(
  activities: readonly ScheduledActivity[],
  owner: Pick<ScheduledActivity, 'id' | 'action'>,
  pipelineId: string,
  nextAction: AutomationAction | undefined,
): OwnedPipelineRelease | undefined {
  if (
    nextAction === undefined ||
    scheduledUserPipelineId({ action: nextAction }) === pipelineId ||
    !isSharedByOtherSchedules(activities, owner, pipelineId)
  )
    return undefined;
  return {
    release: () => releaseOwnedPipeline(owner, pipelineId),
    restore: () => setUserPipelineOwnerAutomation(pipelineId, owner.id),
  };
}

export function keepPipelineRefusal(
  activity: ScheduledActivity,
): string | undefined {
  return activity.installedFrom?.capabilityPackage !== undefined
    ? KEEP_PIPELINE_REFUSED
    : undefined;
}

export interface KeptWorkflowPipeline {
  pipelineId: string;
  lastScheduleValues: WorkflowScheduleValues;
  refusal?: string;
}

export function keptWorkflowPipeline(
  activities: readonly ScheduledActivity[],
  activity: ScheduledActivity,
  requested: boolean,
): KeptWorkflowPipeline | undefined {
  const { action } = activity;
  if (!requested || action.type !== 'worktree_pipeline') return undefined;
  const pipelineId = scheduledUserPipelineId(activity);
  if (
    pipelineId === undefined ||
    isSharedByOtherSchedules(activities, activity, pipelineId)
  )
    return undefined;
  const refusal = keepPipelineRefusal(activity);
  return {
    pipelineId,
    lastScheduleValues: scheduleValuesOf(action),
    ...(refusal !== undefined ? { refusal } : {}),
  };
}

export function keepLastScheduleValues(
  pipelineId: string,
  lastScheduleValues: WorkflowScheduleValues,
): Promise<boolean> {
  return releaseUserPipelineOwnerAutomation(pipelineId, {
    agentHidden: false,
    lastScheduleValues,
  });
}

export function workflowPageInfo(
  activities: readonly ScheduledActivity[],
  pipelineId: string,
): PipelineWorkflowPageInfo {
  const metadata = userPipelineMetadata(pipelineId);
  const empty = pipelineSchedules(activities, pipelineId).length === 0;
  return {
    ...(isAgentGrantedPipeline(metadata) ? { agentGranted: true } : {}),
    ...(empty && metadata.lastScheduleValues !== undefined
      ? { lastScheduleValues: structuredClone(metadata.lastScheduleValues) }
      : {}),
  };
}

async function storedActivities(): Promise<ScheduledActivity[]> {
  const { getAutomationsService } = await import('./service');
  return getAutomationsService().allActivities();
}

function envLayer(value: unknown): Record<string, string> | undefined {
  if (!isRecord(value)) return undefined;
  return Object.fromEntries(
    Object.entries(value).flatMap(([key, entry]) =>
      typeof entry === 'string' ? [[key, entry]] : [],
    ),
  );
}

export function calledUserPipelineIds(pipelineId: string): ReadonlySet<string> {
  const stored = getStoredPipelineBySource('user', pipelineId);
  if (!stored.success || !stored.data) return new Set();
  return calledUserPipelineIdsIn(stored.data.content, pipelineId);
}

export function calledUserPipelineIdsIn(
  pipeline: unknown,
  pipelineId: string,
): ReadonlySet<string> {
  const called = new Set<string>();
  if (!isRecord(pipeline) || !isRecord(pipeline.jobs)) return called;
  for (const job of Object.values(pipeline.jobs)) {
    if (!isRecord(job) || !Array.isArray(job.steps)) continue;
    const steps: readonly unknown[] = job.steps;
    for (const step of steps) {
      if (!isRecord(step) || step.uses !== 'builtin/run-pipeline') continue;
      const ref = isRecord(step.with) ? step.with.pipeline : undefined;
      if (typeof ref !== 'string' || !ref.trim()) continue;
      const resolved = resolveChildPipelineRef({
        ref,
        pipelineEnv: envLayer(pipeline.env),
        jobEnv: envLayer(job.env),
        stepEnv: envLayer(step.env),
      });
      if (resolved.kind === 'literal') called.add(resolved.raw);
      else if (resolved.kind === 'resolved') called.add(resolved.evaluated);
    }
  }
  called.delete(pipelineId);
  return called;
}

const calledCache = new Map<
  string,
  { readonly version: string; readonly called: ReadonlySet<string> }
>();

function calledByRow(row: PipelineInfo): ReadonlySet<string> {
  const version = `${String(row.revision ?? 0)}:${row.updatedAt}`;
  const cached = calledCache.get(row.id);
  if (cached?.version === version) return cached.called;
  const called = calledUserPipelineIds(row.id);
  calledCache.set(row.id, { version, called });
  return called;
}

function workflowCallerCounts(rows: readonly PipelineInfo[]): {
  readonly all: ReadonlyMap<string, number>;
  readonly workflowTrigger: ReadonlyMap<string, number>;
} {
  const all = new Map<string, number>();
  const workflowTrigger = new Map<string, number>();
  const users = rows.filter((row) => row.source === 'user');
  const ids = new Set(users.map((row) => row.id));
  for (const [id] of calledCache) if (!ids.has(id)) calledCache.delete(id);
  for (const row of users) {
    const declaresWorkflow = (row.triggerTypes ?? []).includes('workflow');
    for (const called of calledByRow(row)) {
      if (!ids.has(called)) continue;
      all.set(called, (all.get(called) ?? 0) + 1);
      if (declaresWorkflow)
        workflowTrigger.set(called, (workflowTrigger.get(called) ?? 0) + 1);
    }
  }
  return { all, workflowTrigger };
}

function installedDistributionMode(
  mode: PipelineDistributionMode | undefined,
): PipelineDistributionMode {
  return mode === 'definition_only' ? 'definition_only' : 'package';
}

async function agentTakeoverFacts(
  scope: PipelineAgentTakeoverFacts['scope'],
  pipelineId: string,
  approval: PipelineSavedContentFacts | undefined,
): Promise<PipelineAgentTakeoverFacts> {
  const saved = approval ?? (await scheduleApprovalFacts(pipelineId));
  return {
    scope,
    ...(saved
      ? {
          saved: {
            revision: saved.revision,
            contentDigest: saved.contentDigest,
            packageDigest: saved.packageDigest,
          },
        }
      : {}),
  };
}

export async function withWorkflowPageInfo(
  rows: PipelineInfo[],
): Promise<PipelineInfo[]> {
  if (!rows.some((row) => row.source === 'user')) return rows;
  const activities = await storedActivities();
  const metadataOf = userPipelineLocalMetadataSnapshot();
  const { all: callers, workflowTrigger: triggerCallers } =
    workflowCallerCounts(rows);
  const { listPackageInstalls } =
    await import('../pipelines/pipeline-package-service');
  const installs = new Map(
    (await listPackageInstalls().catch(() => [])).map((record) => [
      record.localPipelineId,
      installedDistributionMode(record.distributionMode),
    ]),
  );
  const { isTakeoverAgentSchedule } = await import('./bot-home-schedule');
  const { isScheduleLimitedToAsk } = await import('./bot-schedule-access');
  const agentScheduled = new Map<string, 'runs' | 'trigger'>();
  for (const activity of activities) {
    if (
      runAgentAuthor(activity.agentAuthor) === undefined ||
      !isTakeoverAgentSchedule(activity)
    )
      continue;
    const pipelineId = scheduledUserPipelineId(activity);
    if (
      pipelineId === undefined ||
      !surelyRunsUserPipeline(activity, pipelineId)
    )
      continue;
    if (
      scheduleRunAgentAuthor(activity) !== undefined ||
      (await isScheduleLimitedToAsk(activity, undefined))
    )
      agentScheduled.set(pipelineId, 'runs');
    else if (!agentScheduled.has(pipelineId))
      agentScheduled.set(pipelineId, 'trigger');
  }
  return Promise.all(
    rows.map(async (rawRow) => {
      if (rawRow.source !== 'user') return rawRow;
      const installedMode = installs.get(rawRow.id);
      const row =
        rawRow.distributionMode === undefined && installedMode !== undefined
          ? { ...rawRow, distributionMode: installedMode }
          : rawRow;
      const page = workflowPageInfo(activities, row.id);
      const facts = isWorkflowOnlyTriggerTypes(row.triggerTypes ?? ['dispatch'])
        ? await scheduleApprovalFacts(row.id)
        : undefined;
      const automationPackage =
        facts !== undefined &&
        pipelineSchedules(activities, row.id).some((activity) => {
          const installed = bundledPackageHolder(
            activities,
            activity,
          )?.installedFrom;
          return (
            installed?.bundledPipelineLocalId !== undefined &&
            installed.capabilityPackage !== undefined
          );
        });
      const scheduleApproval =
        facts === undefined
          ? undefined
          : automationPackage
            ? { ...facts, approved: false, automationPackage: true as const }
            : facts;
      const metadata = metadataOf(row.id);
      const agentSchedule = agentScheduled.get(row.id);
      const takeoverScope =
        runAgentAuthor(metadata.agentAuthor) !== undefined
          ? 'workflow'
          : agentSchedule === 'runs' ||
              (agentSchedule === 'trigger' &&
                !(row.triggerTypes ?? ['dispatch']).includes('dispatch'))
            ? 'schedule'
            : undefined;
      const agentTakeover =
        takeoverScope === undefined
          ? undefined
          : await agentTakeoverFacts(takeoverScope, row.id, facts);
      const browserStepApproval =
        isInstalledForBrowserSteps(metadata, installs.has(row.id)) &&
        browserStepSites(row.id, calledUserPipelineIdsIn) !== undefined
          ? await browserStepApprovalFacts(
              row.id,
              metadata,
              calledUserPipelineIdsIn,
            )
          : undefined;
      const { owner } = metadata;
      const workflowPage = {
        ...page,
        ...(scheduleApproval ? { scheduleApproval } : {}),
        ...(owner !== undefined ? { owner } : {}),
        ...(agentTakeover ? { agentTakeover } : {}),
        ...(browserStepApproval ? { browserStepApproval } : {}),
      };
      const workflowCallers = callers.get(row.id);
      const workflowTriggerCallers = triggerCallers.get(row.id);
      return {
        ...row,
        workflowPage,
        ...(workflowCallers ? { workflowCallers } : {}),
        ...(workflowTriggerCallers ? { workflowTriggerCallers } : {}),
      };
    }),
  );
}

export const WORKFLOW_DUPLICATE_FAILED =
  "This workflow couldn't be duplicated. Try again.";

export const INSTALLED_WORKFLOW_DUPLICATE_REFUSED =
  "Installed workflows can't be duplicated: a copy would run without its packaged skills and plugins.";

export async function workflowPageDuplicateRefusal(
  pipelineId: string,
): Promise<string | undefined> {
  const activities = await storedActivities();
  const metadata = await readUserPipelineMetadata(pipelineId);
  if (!metadata) return WORKFLOW_DUPLICATE_FAILED;
  const owner = pipelineOwnerRecord(activities, pipelineId, metadata);
  return owner?.installedFrom?.capabilityPackage !== undefined
    ? INSTALLED_WORKFLOW_DUPLICATE_REFUSED
    : undefined;
}

export async function copyWorkflowPageFacts(
  sourceId: string,
  copyId: string,
): Promise<boolean> {
  const activities = await storedActivities();
  const metadata = await readUserPipelineMetadata(sourceId);
  if (!metadata) return false;
  const owner = pipelineOwnerRecord(activities, sourceId, metadata);
  const first = owner ?? pipelineSchedules(activities, sourceId)[0];
  const lastScheduleValues =
    first?.action.type === 'worktree_pipeline'
      ? scheduleValuesOf(first.action)
      : metadata.lastScheduleValues;
  const recorded = await releaseUserPipelineOwnerAutomation(copyId, {
    agentHidden:
      metadata.agentHidden === true ||
      (owner !== undefined && ownsOrchestratorPromptPipeline(owner, metadata)),
    ...(lastScheduleValues ? { lastScheduleValues } : {}),
  });
  if (!recorded) return false;
  const preferences = loadPipelinePluginCollectionPreferences({
    type: 'stored',
    source: 'user',
    value: sourceId,
  });
  if (Object.keys(preferences).length > 0)
    await savePipelinePluginCollectionPreferences(
      { type: 'stored', source: 'user', value: copyId },
      preferences,
      'electron_main',
    );
  return true;
}

export async function copyWorkflowNameToSchedules(
  pipelineId: string,
  name: string,
  provenance?: WorkflowProvenanceAuthor,
): Promise<void> {
  const trimmed = name.trim();
  if (trimmed === '') return;
  let activities: ScheduledActivity[];
  try {
    activities = await storedActivities();
  } catch (error) {
    logMainProcessError('Failed to rename a workflow’s schedules', error);
    return;
  }
  const { getAutomationsService } = await import('./service');
  const service = getAutomationsService();
  for (const schedule of pipelineSchedules(activities, pipelineId)) {
    if (schedule.name === trimmed || !firesLocally(schedule)) continue;
    try {
      const renamed = await service.update(
        { id: schedule.id, name: trimmed },
        undefined,
        undefined,
        { provenance: provenance ?? null },
      );
      if (!renamed.ok)
        logMainProcessError('Failed to rename a workflow schedule', {
          operation: 'copy-workflow-name',
        });
    } catch (error) {
      logMainProcessError('Failed to rename a workflow schedule', error);
    }
  }
}
