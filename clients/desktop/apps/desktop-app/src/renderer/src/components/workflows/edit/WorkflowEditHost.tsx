import { useLayoutEffect, useMemo, useState, type JSX } from 'react';
import {
  CenteredLoadingSpinner,
  DelayedLoadingPlaceholder,
} from '@canopy/ui-shared/components';
import { workflowEditBackLabel } from '@/lib/workflows/edit-back';
import {
  workflowEditKey,
  workflowEditTargetForActivity,
  type WorkflowEditTarget,
} from '@/lib/workflows/edit-target';
import { useNavigationStore } from '@/stores/navigationStore';
import type { AutomationsPageBodyApi } from '../../pages/AutomationsPage';
import type { PipelinesPageListApi } from '../../pages/PipelinesPage';
import { PageContent } from '../../shared/PageContent';
import { PageTitlebar } from '../../shared/PageTitlebar';
import { AutomationEditAdapter } from './AutomationEditAdapter';
import { PipelineEditAdapter } from './PipelineEditAdapter';
import { replaceSavedDraft } from './replaceSavedDraft';
import { SharedAutomationEditAdapter } from './SharedAutomationEditAdapter';

export interface WorkflowEditHostProps {
  readonly target: WorkflowEditTarget;
  readonly pipelines: PipelinesPageListApi;
  readonly automations: AutomationsPageBodyApi;
}

export function WorkflowEditHost({
  target,
  pipelines,
  automations,
}: WorkflowEditHostProps): JSX.Element {
  const targetKey = workflowEditKey(target);
  const section = target.section ?? 'definition';
  const backLabel = workflowEditBackLabel(target);
  const [openedKey, setOpenedKey] = useState<string | null>(null);
  const [createError, setCreateError] = useState<{
    draftKey: string;
    activityId: string;
    message: string;
  } | null>(null);
  const focusedActivityId =
    target.kind === 'automation'
      ? target.activityId
      : target.kind === 'pipeline'
        ? target.focusScheduleId
        : undefined;
  const savedCreateError =
    createError?.activityId === focusedActivityId ? createError : null;
  if (
    createError !== null &&
    targetKey !== createError.draftKey &&
    savedCreateError === null
  )
    setCreateError(null);
  const redirect = useMemo(() => {
    if (target.kind !== 'automation') return undefined;
    const activity = automations.activities.find(
      (entry) => entry.id === target.activityId,
    );
    return activity
      ? workflowEditTargetForActivity(activity, {
          ...(target.section !== undefined ? { section: target.section } : {}),
          ...(target.returnTo !== undefined
            ? { returnTo: target.returnTo }
            : {}),
        })
      : undefined;
  }, [automations.activities, target]);
  useLayoutEffect(() => {
    if (redirect) useNavigationStore.getState().replaceWorkflowEdit(redirect);
  }, [redirect]);

  if (redirect) {
    return (
      <div
        className="page-scroll-gutter h-full overflow-auto"
        data-testid="workflow-edit-host"
      >
        <PageTitlebar />
        <DelayedLoadingPlaceholder>
          <div className="py-8">
            <CenteredLoadingSpinner />
          </div>
        </DelayedLoadingPlaceholder>
      </div>
    );
  }

  if (target.kind === 'pipeline') {
    const pending = target.cwd !== undefined && pipelines.projectContextPending;
    if (!pending && openedKey !== targetKey) setOpenedKey(targetKey);
    const waiting = pending && openedKey !== targetKey;
    return (
      <div
        className="page-scroll-gutter flex h-full min-h-0 w-full flex-col overflow-y-auto"
        data-testid="workflow-edit-host"
      >
        <PageTitlebar />
        <PageContent
          bottomInset="tight"
          className="flex min-h-0 flex-1 flex-col"
        >
          {waiting ? (
            <DelayedLoadingPlaceholder className="">
              <div className="box-content flex min-h-full flex-1 py-8">
                <CenteredLoadingSpinner className="" />
              </div>
            </DelayedLoadingPlaceholder>
          ) : (
            <PipelineEditAdapter
              key={targetKey}
              target={target}
              targetKey={targetKey}
              section={section}
              backLabel={backLabel}
              pipelines={pipelines}
              automations={automations}
              scheduleCreateError={savedCreateError ?? undefined}
            />
          )}
        </PageContent>
      </div>
    );
  }

  return (
    <div
      className="page-scroll-gutter h-full overflow-auto"
      data-testid="workflow-edit-host"
    >
      <PageTitlebar />
      <PageContent>
        {target.kind === 'shared-automation' ? (
          <SharedAutomationEditAdapter
            key={targetKey}
            targetKey={targetKey}
            remoteId={target.remoteId}
            fallbackName={target.name}
            section={section}
            backLabel={backLabel}
          />
        ) : target.kind === 'automation' ? (
          <AutomationEditAdapter
            key={targetKey}
            kind="automation"
            activityId={target.activityId}
            createError={savedCreateError?.message}
            targetKey={targetKey}
            section={section}
            backLabel={backLabel}
            automations={automations}
          />
        ) : (
          <AutomationEditAdapter
            key={targetKey}
            kind="automation-draft"
            onDraftCreated={(activityId, message): void => {
              if (message)
                setCreateError({ draftKey: targetKey, activityId, message });
              replaceSavedDraft(targetKey, { kind: 'automation', activityId });
            }}
            {...(target.seed !== undefined ? { seed: target.seed } : {})}
            targetKey={targetKey}
            section={section}
            backLabel={backLabel}
            automations={automations}
          />
        )}
      </PageContent>
    </div>
  );
}
