import type { ArchiveScheduleImpact } from '@canopy/protocol/automations';
import {
  isSameWorkspaceContext,
  parseWorkspaceContext,
} from '@canopy/protocol/workspace-context';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { detectChatStoreSurface } from '@/stores/chat/surface';
import { openAgentArtifactNavigation } from '@/components/chat/agent-artifact-navigation';
import { getSidebarScopingContext } from '@/components/sidebar/useSidebarScopingContext';
import { useNavigationStore } from '@/stores/navigationStore';
import { useWorkspaceContextStore } from '@/stores/workspaceContextStore';

function openInPlace(schedule: ArchiveScheduleImpact): void {
  const navigation = useNavigationStore.getState();
  if (schedule.calledWorkflow) {
    // The dependency is the called workflow's: it is the one to duplicate.
    navigation.openWorkflowEdit({
      kind: 'pipeline',
      pipelineId: schedule.calledWorkflow.id,
      source: 'user',
    });
  } else if (schedule.userWorkflowId) {
    navigation.openWorkflowEdit({
      kind: 'pipeline',
      pipelineId: schedule.userWorkflowId,
      source: 'user',
      section: 'trigger',
      focusScheduleId: schedule.scheduleId,
    });
  } else {
    navigation.openAutomationEdit({ activityId: schedule.scheduleId });
  }
}

function openSchedule(schedule: ArchiveScheduleImpact): void {
  if (detectChatStoreSurface() === 'app-advisor') {
    // The main window resolves the schedule to its workflow page and
    // focuses it on the Trigger tab, or opens the called workflow.
    void openAgentArtifactNavigation(
      schedule.calledWorkflow
        ? {
            kind: 'pipeline_editor',
            pipelineId: schedule.calledWorkflow.id,
            source: 'user',
          }
        : {
            kind: 'automation_editor',
            activityId: schedule.scheduleId,
            section: 'trigger',
          },
    );
    return;
  }
  openInPlace(schedule);
}

export function openAffectedWorkflow(schedule: ArchiveScheduleImpact): void {
  // The schedule's page lives in the context it runs in: switch there
  // first, as opening a notification or Overview row does. The switch
  // reaches every window, so the Orchestrator's handoff lands there too. A
  // rejected switch opens nothing rather than a page this context can't
  // show.
  const selected = getSidebarScopingContext();
  const owner =
    schedule.executionContext === undefined
      ? null
      : parseWorkspaceContext(schedule.executionContext);
  if (
    selected === undefined ||
    owner === null ||
    isSameWorkspaceContext(owner, selected)
  ) {
    openSchedule(schedule);
    return;
  }
  void useWorkspaceContextStore
    .getState()
    .setContext(owner)
    .then(
      () => openSchedule(schedule),
      (error: unknown) => reportClientAppError(error),
    );
}
