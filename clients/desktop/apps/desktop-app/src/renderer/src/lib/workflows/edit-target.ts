import type {
  PipelineInfo,
  PipelinePromotedReconciliation,
} from '@canopy/execution-engine/types/pipeline';
import type {
  ScheduledActivity,
  WorkflowEditSection,
} from '@canopy/desktop-shared/types';
import type { PipelineDocumentLocator } from '@/lib/pipelineDocument';
import type { PipelineEditDeepLink } from '@/stores/navigationStore';

export type AutomationDraftSeed =
  | {
      readonly projectId: string;
      readonly isCowork: boolean;
      readonly existingWorktreeId?: string;
      readonly name?: string;
      readonly prompt?: string;
    }
  | {
      readonly name: string;
      readonly trigger: 'cron' | 'one_time';
    }
  | { readonly botId: string };

export interface WorkflowEditTargetCommon {
  section?: WorkflowEditSection;
  returnTo?: WorkflowEditTarget;
}

export type WorkflowEditTarget =
  | (WorkflowEditTargetCommon &
      PipelineEditDeepLink & {
        kind: 'pipeline';
        draftKey?: string;
        focusScheduleId?: string;
        focusSendStep?: {
          jobId: string;
          stepIndex: number;
          activityId: string;
        };
      })
  | (WorkflowEditTargetCommon & { kind: 'automation'; activityId: string })
  | (WorkflowEditTargetCommon & {
      kind: 'automation-draft';
      draftKey: string;
      seed?: AutomationDraftSeed;
    })
  | (WorkflowEditTargetCommon & {
      kind: 'shared-automation';
      remoteId: string;
      name?: string;
    });

let draftSequence = 0;

export function newWorkflowDraftKey(): string {
  draftSequence += 1;
  return `draft-${Date.now().toString(36)}-${draftSequence.toString(36)}`;
}

function isNewPipelineDraft(
  target: Extract<WorkflowEditTarget, { kind: 'pipeline' }>,
): boolean {
  return target.pipelineId === null && !target.sharedRemoteId;
}

export function isWorkflowEditDraft(target: WorkflowEditTarget): boolean {
  if (target.kind === 'automation-draft') return true;
  return target.kind === 'pipeline' && isNewPipelineDraft(target);
}

const MAX_PROMOTED_WORKFLOW_DRAFTS = 200;
const promotedWorkflowDrafts = new Map<
  string,
  Extract<WorkflowEditTarget, { kind: 'pipeline' }>
>();
interface WorkflowDraftReconciliation {
  readonly draftKey: string;
  readonly ownerKey: string;
  readonly reconciliation: PipelinePromotedReconciliation;
}

const workflowDraftReconciliations = new Map<
  string,
  WorkflowDraftReconciliation
>();
const reconciliationListeners = new Set<() => void>();

export function subscribeWorkflowDraftReconciliation(
  listener: () => void,
): () => void {
  reconciliationListeners.add(listener);
  return (): void => {
    reconciliationListeners.delete(listener);
  };
}

function notifyWorkflowDraftReconciliation(): void {
  for (const listener of reconciliationListeners) listener();
}

function promotedDraftMapKey(ownerKey: string, draftKey: string): string {
  return JSON.stringify([ownerKey, draftKey]);
}

export function rememberWorkflowDraftReconciliation(
  draftKey: string,
  ownerKey: string,
  reconciliation: PipelinePromotedReconciliation,
): void {
  workflowDraftReconciliations.set(promotedDraftMapKey(ownerKey, draftKey), {
    draftKey,
    ownerKey,
    reconciliation,
  });
  notifyWorkflowDraftReconciliation();
}

export function findWorkflowDraftReconciliation(
  ownerKey: string,
  draftKey?: string,
  definitionId?: string,
): WorkflowDraftReconciliation | null {
  if (draftKey !== undefined) {
    const pending = workflowDraftReconciliations.get(
      promotedDraftMapKey(ownerKey, draftKey),
    );
    if (pending) return pending;
  }
  if (definitionId !== undefined) {
    for (const pending of workflowDraftReconciliations.values()) {
      if (
        pending.ownerKey === ownerKey &&
        pending.reconciliation.id === definitionId
      )
        return pending;
    }
  }
  return null;
}

export function acknowledgeRememberedWorkflowDraftReconciliation(
  draftKey: string,
  ownerKey: string,
  reconciliation: PipelinePromotedReconciliation,
): void {
  const key = promotedDraftMapKey(ownerKey, draftKey);
  if (
    workflowDraftReconciliations.get(key)?.reconciliation === reconciliation
  ) {
    workflowDraftReconciliations.delete(key);
    recordPromotedWorkflowDraft(
      draftKey,
      { kind: 'pipeline', pipelineId: reconciliation.id, source: 'user' },
      ownerKey,
    );
    notifyWorkflowDraftReconciliation();
  }
}

export function recordPromotedWorkflowDraft(
  draftKey: string,
  savedTarget: Extract<WorkflowEditTarget, { kind: 'pipeline' }>,
  ownerKey: string,
): void {
  if (isNewPipelineDraft(savedTarget)) return;
  const key = promotedDraftMapKey(ownerKey, draftKey);
  const {
    draftKey: _ignoredDraftKey,
    section: _ignoredSection,
    returnTo: _ignoredReturnTo,
    ...identity
  } = savedTarget;
  void _ignoredDraftKey;
  void _ignoredSection;
  void _ignoredReturnTo;
  promotedWorkflowDrafts.delete(key);
  promotedWorkflowDrafts.set(key, identity);
  while (promotedWorkflowDrafts.size > MAX_PROMOTED_WORKFLOW_DRAFTS) {
    const oldest = promotedWorkflowDrafts.keys().next().value;
    if (oldest === undefined) break;
    promotedWorkflowDrafts.delete(oldest);
  }
}

export function resolvePromotedWorkflowDraftTarget(
  target: WorkflowEditTarget,
  ownerKey: string,
): WorkflowEditTarget {
  const resolvedReturnTo =
    target.returnTo !== undefined
      ? resolvePromotedWorkflowDraftTarget(target.returnTo, ownerKey)
      : undefined;
  if (
    target.kind === 'pipeline' &&
    !target.sharedRemoteId &&
    target.draftKey !== undefined
  ) {
    const pending = findWorkflowDraftReconciliation(ownerKey, target.draftKey);
    const promoted:
      | Extract<WorkflowEditTarget, { kind: 'pipeline' }>
      | undefined = pending
      ? {
          kind: 'pipeline',
          pipelineId: pending.reconciliation.id,
          source: 'user',
        }
      : promotedWorkflowDrafts.get(
          promotedDraftMapKey(ownerKey, target.draftKey),
        );
    if (promoted !== undefined) {
      return {
        ...target,
        ...promoted,
        draftKey: undefined,
        cwd: promoted.cwd,
        filePath: promoted.filePath,
        returnTo: resolvedReturnTo,
      };
    }
  }
  if (resolvedReturnTo !== target.returnTo) {
    return { ...target, returnTo: resolvedReturnTo };
  }
  return target;
}

export function clearPromotedWorkflowDrafts(): void {
  promotedWorkflowDrafts.clear();
  workflowDraftReconciliations.clear();
  notifyWorkflowDraftReconciliation();
}

export function withWorkflowDraftKey(
  target: WorkflowEditTarget,
): WorkflowEditTarget {
  if (target.kind !== 'pipeline' || target.draftKey !== undefined) {
    return target;
  }
  return isNewPipelineDraft(target)
    ? { ...target, draftKey: newWorkflowDraftKey() }
    : target;
}

export function workflowEditKey(target: WorkflowEditTarget): string {
  switch (target.kind) {
    case 'pipeline':
      if (target.draftKey !== undefined && isNewPipelineDraft(target)) {
        return `pipeline-draft:${target.draftKey}`;
      }
      return `pipeline:${JSON.stringify([
        target.source ?? null,
        target.sharedRemoteId ?? null,
        target.cwd ?? null,
        target.filePath ?? null,
        target.pipelineId,
      ])}`;
    case 'automation':
      return `automation:${target.activityId}`;
    case 'automation-draft':
      return `automation-draft:${target.draftKey}`;
    case 'shared-automation':
      return `shared-automation:${target.remoteId}`;
  }
}

export function workflowViewPreferenceKey(info: PipelineInfo): string | null {
  switch (info.source) {
    case 'shared':
      return info.remoteId ? `shared:${info.remoteId}` : null;
    case 'project':
      return info.filePath ? `project:${info.filePath}` : null;
    case 'curated':
    case 'user':
    case 'bundled':
      return `${info.source}:${info.id}`;
    default:
      return null;
  }
}

function hasPipelineLocation(
  target: Extract<WorkflowEditTarget, { kind: 'pipeline' }>,
): boolean {
  return (
    target.source !== undefined ||
    target.sharedRemoteId !== undefined ||
    target.cwd !== undefined ||
    target.filePath !== undefined
  );
}

export function isSameWorkflowEditItem(
  a: WorkflowEditTarget,
  b: WorkflowEditTarget,
): boolean {
  if (workflowEditKey(a) === workflowEditKey(b)) return true;
  if (a.kind !== 'pipeline' || b.kind !== 'pipeline') return false;
  if (isNewPipelineDraft(a) || isNewPipelineDraft(b)) return false;
  if (a.sharedRemoteId !== undefined && a.sharedRemoteId === b.sharedRemoteId) {
    return true;
  }
  return (
    a.pipelineId === b.pipelineId &&
    (!hasPipelineLocation(a) || !hasPipelineLocation(b))
  );
}

export function pipelineEditLinkFromLocator(
  locator: PipelineDocumentLocator,
): PipelineEditDeepLink {
  return {
    pipelineId: locator.pipelineId,
    ...(locator.cwd !== undefined ? { cwd: locator.cwd } : {}),
    ...(locator.pipelineFilePath !== undefined
      ? { filePath: locator.pipelineFilePath }
      : {}),
    ...(locator.pipelineSource !== undefined
      ? { source: locator.pipelineSource }
      : {}),
    ...(locator.sharedRemoteId !== undefined
      ? { sharedRemoteId: locator.sharedRemoteId }
      : {}),
  };
}

export function workflowPageIdForActivity(
  activity: Pick<
    ScheduledActivity,
    'action' | 'ownedPipeline' | 'workflowSchedule'
  >,
): string | undefined {
  if (activity.workflowSchedule === undefined) return undefined;
  const stored = activity.ownedPipeline?.storedAction ?? activity.action;
  if (stored.type !== 'worktree_pipeline') return undefined;
  return activity.workflowSchedule.pipelineId;
}

export function workflowEditTargetForActivity(
  activity: Pick<
    ScheduledActivity,
    'id' | 'action' | 'ownedPipeline' | 'workflowSchedule'
  >,
  link: Pick<WorkflowEditTargetCommon, 'section' | 'returnTo'> = {},
): Extract<WorkflowEditTarget, { kind: 'pipeline' }> | undefined {
  const pipelineId = workflowPageIdForActivity(activity);
  if (pipelineId === undefined) return undefined;
  return {
    kind: 'pipeline',
    pipelineId,
    source: 'user',
    section: link.section === 'runs' ? 'runs' : 'trigger',
    focusScheduleId: activity.id,
    ...(link.returnTo !== undefined ? { returnTo: link.returnTo } : {}),
  };
}
