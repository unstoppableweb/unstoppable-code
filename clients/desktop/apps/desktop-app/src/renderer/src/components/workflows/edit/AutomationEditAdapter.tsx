import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
} from 'react';
import { useCapabilities } from '@canopy/app-state';
import { automationRunHoldsActivity } from '@canopy/desktop-shared/lib/automation-run-phase';
import type {
  ScheduledActivity,
  WorkflowEditSection,
} from '@canopy/desktop-shared/types';
import { workflowScheduleStop } from '@canopy/desktop-shared/lib/workflow-schedule-destination';
import {
  ScheduleAddedByLine,
  WorkflowEditShell,
  resolveWorkflowEditPlan,
  type UnsavedChangesSaveResult,
} from '@canopy/ui-app/workflows';
import { Notice, NoticeButton } from '@canopy/ui-shared/components';
import { useCurrentUiStateReporter } from '@/hooks/useCurrentUiStateReporter';
import type { AutomationDraftSeed } from '@/lib/workflows/edit-target';
import { useAutomationsStore } from '@/stores/automationsStore';
import { useNavigationStore } from '@/stores/navigationStore';
import { useProjectsStore } from '@/stores/projectsStore';
import { addToast, type ToastMeta } from '@/stores/toastStore';
import { useAutomationChatTargetAvailability } from '../../automations/useAutomationChatTargetAvailability';
import {
  ActivityFormBody,
  type ActivityFormBodyHandle,
  type ActivityFormChangeMeta,
} from '../../automations/form/ActivityFormBody';
import {
  automationDraftFromSeed,
  hasChatAuthoredPayload,
  type FormState,
} from '../../automations/form/automationFormState';
import { SHARED_PIPELINE_REVIEW_NEEDED_MESSAGE } from '../../automations/ReviewSharedPipelineChangeModal';
import type { AutomationsPageBodyApi } from '../../pages/AutomationsPage';
import { openPipelineExecutionFromUi } from '@/lib/panels/open-pipeline-execution';
import { AutomationConditionSetup } from './AutomationConditionSetup';
import { scheduleRunsIn } from '@/lib/scheduleRunsIn';
import { FormStateScheduleSetup } from './FormStateScheduleSetup';
import { AutomationDesignerSection } from './AutomationDesignerSection';
import { AutomationRunsSection } from './AutomationRunsSection';
import {
  automationAddedBy,
  automationTriggerTitle,
} from './automationDesignerModel';
import { useAutomationActionCard } from './useAutomationActionCard';
import { classifyAutomationRunNow } from './automationRunNowOutcome';
import {
  useScheduleDrafts,
  type ScheduleDraftError,
} from './useScheduleDrafts';
import { useWorkflowEditGuard } from './useWorkflowEditGuard';
import { WorkflowEditNotFound } from './WorkflowEditNotFound';

const NO_RUNS_YET = 'No runs yet';
const DEFINITION_BLOCKS_SAVE = 'Fix the issues in Definition, then save.';

export type AutomationEditAdapterProps = {
  readonly targetKey: string;
  readonly section: WorkflowEditSection;
  readonly backLabel: string;
  readonly automations: AutomationsPageBodyApi;
} & (
  | {
      readonly kind: 'automation';
      readonly activityId: string;
      readonly createError?: string;
    }
  | {
      readonly kind: 'automation-draft';
      readonly seed?: AutomationDraftSeed;
      readonly onDraftCreated: (activityId: string, error?: string) => void;
    }
);

function setSection(section: WorkflowEditSection): void {
  useNavigationStore.getState().setWorkflowEditSection(section);
}

function goBack(): void {
  useNavigationStore.getState().closeWorkflowEdit();
}

const RUN_STARTED = 'Run started';
const VIEW_RUN = 'View run';

/**
 * A recorded run's toast, whose View run opens that run in its automation.
 * The toast can outlive the editor, so it keeps the run's own ids.
 */
function runToastMeta(
  activityId: string,
  runId: string,
  actionTestId: string,
): ToastMeta {
  return {
    action: {
      label: VIEW_RUN,
      testId: actionTestId,
      onClick: (): void =>
        useNavigationStore.getState().openAutomationEdit({ activityId, runId }),
    },
    // Feedback to the click, with the app in front: always in the app, and
    // never a native banner.
    forceInApp: true,
    suppressOsNotification: true,
  };
}

/**
 * One automation in the Workflows edit shell (CAN-4072): the form split into
 * Definition and Trigger over one draft, and the run history in Runs. A new
 * draft and a saved automation share this adapter; a draft that saves swaps
 * to its saved id without asking.
 */
export function AutomationEditAdapter(
  props: AutomationEditAdapterProps,
): JSX.Element {
  const { automations } = props;
  const activityId = props.kind === 'automation' ? props.activityId : null;
  const activity = useMemo(
    () =>
      activityId === null
        ? null
        : (automations.activities.find((entry) => entry.id === activityId) ??
          null),
    [activityId, automations.activities],
  );

  // The automation last shown. A workspace-context change empties the list
  // and loads it again; the open editor and its unsaved edits stay meanwhile.
  const [lastShown, setLastShown] = useState(activity);
  if (activity !== null && activity !== lastShown) setLastShown(activity);
  const shown =
    activity ??
    (automations.loading && lastShown?.id === activityId ? lastShown : null);

  if (activityId !== null && shown === null) {
    if (automations.loading) {
      return (
        <WorkflowEditNotFound
          kind="automation"
          loading
          backLabel={props.backLabel}
        />
      );
    }
    return (
      <WorkflowEditNotFound kind="automation" backLabel={props.backLabel} />
    );
  }
  return (
    <AutomationEditor
      key={props.targetKey}
      {...props}
      activity={shown}
      seed={props.kind === 'automation-draft' ? props.seed : undefined}
    />
  );
}

interface AutomationEditorProps {
  readonly targetKey: string;
  readonly section: WorkflowEditSection;
  readonly backLabel: string;
  readonly automations: AutomationsPageBodyApi;
  /** Null for a new draft. */
  readonly activity: ScheduledActivity | null;
  readonly seed?: AutomationDraftSeed;
  readonly createError?: string;
  readonly onDraftCreated?: (activityId: string, error?: string) => void;
}

/** The single draft this editor holds. */
const DRAFT_KEY = 'automation';

/** An If command's first line, as its card's title. */
function firstLine(command: string): string {
  return command.trim().split('\n')[0]?.trim() ?? '';
}

function AutomationEditor({
  targetKey,
  section,
  backLabel,
  automations,
  activity,
  seed,
  createError,
  onDraftCreated,
}: AutomationEditorProps): JSX.Element {
  const capabilities = useCapabilities();
  const projects = useProjectsStore((s) => s.projects);
  const recentRuns = useAutomationsStore((s) => s.recentRuns);

  const [canSubmit, setCanSubmit] = useState(true);
  const [uncommittedPrompt, setUncommittedPrompt] = useState(false);
  const canSubmitRef = useRef(canSubmit);
  canSubmitRef.current = canSubmit;
  const definitionRef = useRef<ActivityFormBodyHandle>(null);
  const sectionRef = useRef(section);
  sectionRef.current = section;

  const sources = useMemo(
    () => [
      {
        key: DRAFT_KEY,
        activity,
        ...(seed ? { seed } : {}),
        ...(createError
          ? { initialError: { message: createError, section: null } }
          : {}),
      },
    ],
    [activity, seed, createError],
  );
  const schedules = useScheduleDrafts({
    sources,
    beforeSave: (key) => {
      // The Definition body blocks Save on checks only it can make (a
      // pending or invalid prompt, a chat that is gone). The unsaved-changes
      // prompt saves through here, so it honors them too.
      if (canSubmitRef.current) return null;
      schedules.setError(key, {
        message: DEFINITION_BLOCKS_SAVE,
        section: 'definition',
      });
      if (sectionRef.current !== 'definition') setSection('definition');
      // Shown in Definition (above), not as the prompt's request error, so
      // it clears once Definition stops blocking.
      return { ok: false };
    },
    // The blocking field is in the other section: show it.
    onBlockedSection: (blocked) => {
      if (blocked !== sectionRef.current) setSection(blocked);
    },
    onCreated: (_key, saved, _pending, refusal) => {
      onDraftCreated?.(saved.id, refusal?.message);
    },
  });
  const [schedule] = schedules.drafts;
  const state = schedule?.state ?? automationDraftFromSeed(seed);
  const error = schedule?.error ?? null;
  const { saving, deleting } = schedules;
  const dirty = schedules.dirty || uncommittedPrompt;
  const { change, discard, remove, setError, toggle } = schedules;
  const saveDraft = schedules.save;

  // Once Definition stops blocking, its "fix the issues" message is stale.
  useEffect(() => {
    if (!canSubmit) return;
    setError(DRAFT_KEY, (current) =>
      current?.message === DEFINITION_BLOCKS_SAVE ? null : current,
    );
  }, [canSubmit, setError]);

  const draft = activity === null;

  // An automation with an If command shows its "Only continue if" card
  // (CAN-7836 phase 07). Once shown it stays while the editor is open, so
  // clearing the command to type another doesn't take the card away.
  const [conditionShown, setConditionShown] = useState(false);
  if (!conditionShown && state.ifCommand.trim() !== '') setConditionShown(true);
  const handleChange = useCallback(
    (next: FormState, meta: ActivityFormChangeMeta): void => {
      change(DRAFT_KEY, next, meta);
    },
    [change],
  );

  const save = useCallback(
    (): Promise<UnsavedChangesSaveResult> => saveDraft(DRAFT_KEY),
    [saveDraft],
  );
  const discardEdits = useCallback((): void => {
    discard();
    setUncommittedPrompt(false);
    setConditionShown(false);
  }, [discard]);

  const guard = useWorkflowEditGuard({
    isDirty: dirty,
    save,
    discard: discardEdits,
    targetKey,
  });

  const handleSave = useCallback((): void => {
    // The Definition body runs its own checks first (a pending prompt
    // editor, an unresolved chat). Without it nothing in it can block.
    if (definitionRef.current) {
      void definitionRef.current.submit();
      return;
    }
    void save();
  }, [save]);

  const handleToggle = useCallback(
    (next: boolean): void => {
      toggle(DRAFT_KEY, next);
    },
    [toggle],
  );

  // The shell confirms first, and shows a refusal in its confirmation.
  const handleDelete = useCallback(async (): Promise<void> => {
    await remove(DRAFT_KEY);
    guard.runWithoutNavigationGuard(goBack);
  }, [guard, remove]);

  const chatTarget = useAutomationChatTargetAvailability(activity);
  // Called here, not in renderSection: it reads the picked Bot's name.
  const card = useAutomationActionCard(state, activity, projects);
  const runActive =
    activity !== null &&
    recentRuns.some(
      (run) =>
        run.activityId === activity.id && automationRunHoldsActivity(run),
    );
  const running =
    activity !== null && automations.runningActivityId === activity.id;

  // CAN-8295: a Run now reply can wait for the run to finish. Only the
  // latest press in this editor, still on the same automation, writes the
  // notice; leaving the editor drops a pending one.
  const runAttemptRef = useRef(0);
  const editorActivityId = activity?.id ?? null;
  useLayoutEffect(
    () => (): void => {
      runAttemptRef.current += 1;
    },
    [editorActivityId],
  );
  const { runNow } = automations;
  const handleRunNow = useCallback(async (): Promise<void> => {
    if (activity === null) return;
    const activityId = activity.id;
    const runName = activity.name.trim() || 'this workflow';
    runAttemptRef.current += 1;
    const attempt = runAttemptRef.current;
    // A new press retires the last press's error, not a save's.
    setError(DRAFT_KEY, (current) => (current?.fromRun ? null : current));
    const response = await runNow(activity);
    const outcome = classifyAutomationRunNow(response, runName);
    switch (outcome.kind) {
      case 'none':
        return;
      case 'error': {
        if (attempt !== runAttemptRef.current) return;
        setError(DRAFT_KEY, {
          message: outcome.message,
          section: null,
          fromRun: true,
        });
        return;
      }
      case 'started':
        addToast(
          RUN_STARTED,
          'success',
          undefined,
          runToastMeta(
            activityId,
            outcome.runId,
            'automation-run-started-view-run',
          ),
        );
        return;
      case 'skipped':
        addToast(
          outcome.message,
          'info',
          undefined,
          runToastMeta(
            activityId,
            outcome.runId,
            'automation-run-skipped-view-run',
          ),
        );
        return;
    }
  }, [activity, runNow, setError]);

  const plan = resolveWorkflowEditPlan({
    kind: 'automation',
    readOnly: false,
    dirty,
    saving: saving || deleting,
    draft,
    canSubmit: canSubmit && schedule?.retired !== true,
    userOwned: true,
    shareable: activity?.action.type !== 'pipeline_execution_resume',
    capabilities,
  });
  const runAction = plan.actions.run;
  const planWithRun =
    runAction.visible &&
    !runAction.disabled &&
    (runActive || chatTarget.blocked)
      ? {
          ...plan,
          actions: {
            ...plan.actions,
            run: { ...runAction, disabled: true },
          },
        }
      : plan;

  useCurrentUiStateReporter('workflows.editShell', {
    kind: 'automation',
    ...(activity ? { id: activity.id } : {}),
    section,
    dirty,
    readonly: false,
    draft,
  });

  const name = state.name.trim() || (draft ? 'New workflow' : 'Workflow');
  // A save from the unsaved-changes prompt that failed shows here too.
  const shownError: ScheduleDraftError | null =
    error ?? (guard.error ? { message: guard.error, section: null } : null);

  const renderSection = (id: WorkflowEditSection): JSX.Element | null => {
    if (schedule?.retired) return null;
    if (id === 'runs') {
      if (activity === null) {
        return (
          <p className="text-s fg-tertiary" data-testid="workflow-edit-no-runs">
            {NO_RUNS_YET}
          </p>
        );
      }
      return (
        <AutomationRunsSection activity={activity} automations={automations} />
      );
    }
    const fieldGroup = id === 'definition' ? 'definition' : 'trigger';
    const body = (
      <ActivityFormBody
        state={state}
        saving={saving}
        projects={projects}
        scope={automations.scope}
        error={shownError?.section === fieldGroup ? shownError.message : null}
        onChange={handleChange}
        onSubmit={async (): Promise<void> => {
          await save();
        }}
        fieldGroup={fieldGroup}
        // The shell keeps every section mounted, hidden but the one shown:
        // a hidden form doesn't scan its cron.
        active={section === id}
        // A saved automation turns on and off from the shell's menu; a draft
        // sets it here, saved with the rest.
        showEnabledField={draft}
        // CAN-8150: a stopped schedule's fires are skipped.
        hideNextRun={
          activity !== null && workflowScheduleStop(activity) !== undefined
        }
        runsIn={scheduleRunsIn(activity)}
        {...(id === 'definition'
          ? {
              handleRef: definitionRef,
              onSubmitAvailabilityChange: setCanSubmit,
              onUncommittedPromptChange: setUncommittedPrompt,
            }
          : {})}
      />
    );
    if (id !== 'definition') {
      const addedBy = automationAddedBy(activity, projects);
      return addedBy === undefined ? (
        body
      ) : (
        <div className="flex flex-col gap-3">
          {body}
          <ScheduleAddedByLine actor={addedBy} />
        </div>
      );
    }
    // Definition is the Designer: the trigger, the one action and its fields
    // (CAN-4224 phase 06). The trigger's fields stay in Trigger.
    const { workflow, executionId } = card;
    return (
      <AutomationDesignerSection
        card={card}
        triggerTitle={automationTriggerTitle(state)}
        // When it runs, edited in the trigger's panel over the same form the
        // Trigger tab edits (CAN-7836 phase 07).
        triggerSetup={
          <FormStateScheduleSetup
            state={state}
            onChange={(next): void => handleChange(next, { origin: 'user' })}
            runsIn={scheduleRunsIn(activity)}
            // The Designer is in Definition; hidden, it doesn't scan.
            active={section === 'definition'}
            allowKindChange
            // As the Trigger tab: an automation a chat wrote keeps its time.
            readonly={saving || hasChatAuthoredPayload(state)}
          />
        }
        // A save refused on a Definition field shows the action's panel,
        // where that field and its error are.
        definitionError={
          shownError?.section === 'definition' ? shownError : null
        }
        onOpenTrigger={(): void => setSection('trigger')}
        {...(conditionShown
          ? {
              condition: {
                title: firstLine(state.ifCommand) || 'Only continue if',
                setup: (
                  <AutomationConditionSetup
                    command={state.ifCommand}
                    // As the Trigger tab, which hides it for a chat's.
                    readonly={saving || hasChatAuthoredPayload(state)}
                    onChange={(ifCommand): void =>
                      handleChange({ ...state, ifCommand }, { origin: 'user' })
                    }
                    onMore={(): void => setSection('trigger')}
                  />
                ),
              },
            }
          : {})}
        {...(workflow
          ? {
              onOpenWorkflow: (): void =>
                useNavigationStore.getState().openPipelineEdit(workflow),
            }
          : {})}
        {...(executionId !== undefined
          ? {
              onOpenRun: (): void =>
                void openPipelineExecutionFromUi({ executionId }),
            }
          : {})}
      >
        {body}
      </AutomationDesignerSection>
    );
  };

  // A refused request is not about one field, so it shows above the
  // sections, whichever one is open.
  const requestError =
    shownError !== null && shownError.section === null ? (
      <Notice
        errorSource="automations-form-error-shown"
        intent="destructive"
        data-testid="automations-form-error"
      >
        {shownError.message}
      </Notice>
    ) : null;
  const reviewNotice = activity?.sharedPipelineReview ? (
    <Notice
      intent="attention"
      data-testid="automation-details-review-notice"
      actions={
        <NoticeButton
          variant="primary"
          onClick={(): void => void handleRunNow()}
          data-testid="automation-details-review-pipeline"
        >
          Review
        </NoticeButton>
      }
    >
      {SHARED_PIPELINE_REVIEW_NEEDED_MESSAGE}
    </Notice>
  ) : null;
  const notices =
    requestError !== null || reviewNotice !== null ? (
      <>
        {requestError}
        {reviewNotice}
      </>
    ) : undefined;

  return (
    <WorkflowEditShell
      kind="automation"
      name={name}
      backLabel={backLabel}
      onBack={goBack}
      plan={planWithRun}
      section={section}
      onSectionChange={setSection}
      renderSection={renderSection}
      targetKey={targetKey}
      notices={notices}
      onSave={handleSave}
      onDiscard={(): void => {
        discardEdits();
        guard.clearError();
      }}
      // Run and Share stay in place on a draft, disabled until it is saved.
      onRun={(): void => void handleRunNow()}
      onShare={(): void => {
        if (activity !== null) automations.share(activity);
      }}
      {...(activity !== null ? { onDelete: handleDelete } : {})}
      enabled={state.enabled}
      onToggleEnabled={handleToggle}
      actionLabels={{
        run: 'Run now',
        save: draft ? 'Create workflow' : 'Save',
      }}
      actionTestIds={{
        save: 'automations-form-submit',
        run: 'automation-details-run-now',
        share: 'automation-details-share',
        toggle: 'automations-form-enabled',
        delete: 'automation-details-delete',
      }}
      busyActions={{ save: saving, run: running }}
      unsavedPrompt={guard.prompt}
    />
  );
}
