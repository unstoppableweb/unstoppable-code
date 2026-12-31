import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { create } from 'zustand';
import type {
  WorkflowsPanelClient,
  WorkflowsPanelIntent,
  WorkflowsPanelLibraryRow,
  WorkflowsPanelMakerLine,
  WorkflowsPanelRowPlace,
  WorkflowsPanelScope,
  WorkflowsPanelSnapshot,
  WorkflowsPanelTarget,
} from '@canopy/app-core';
import { worktreeNameOf } from '@canopy/protocol/worktree-reference';
import { isSavedReferenceOfWorktreeRow } from '@canopy/desktop-shared/lib/worktree-saved-references';
import type {
  ScheduledActivity,
  ScheduledActivityAddedBy,
} from '@canopy/desktop-shared/types';
import type { WorkflowCreatedByRow } from '@canopy/protocol/pipelines';
import { BOTS_EXPERIMENT_ID } from '@canopy/protocol/experiments';
import type { WorkflowTarget } from '@canopy/pipeline-interop/workflow-target';
import { botIdForProjectId } from '@canopy/protocol/chat-targets';
import { getAutomationTriggerLabel } from '@canopy/desktop-shared/lib/automations';
import type { PipelineInfo } from '@canopy/execution-engine/types/pipeline';
import {
  describePipelineTriggers,
  pipelineTriggerKinds,
} from '@canopy/ui-app/workflows';
import { useAutomationsStore } from '@/stores/automationsStore';
import { useAppAdvisorWatchersStore } from '@/stores/appAdvisorWatchersStore';
import { useProjectsStore } from '@/stores/projectsStore';
import { useNavigationStore } from '@/stores/navigationStore';
import {
  getLabsFeatureEnabled,
  subscribeLabsFeature,
} from '@/stores/labsExperimentsStore';
import { isCoworkChatTarget } from '@/lib/cowork';
import { getWorkspaceDisplayName } from '@/lib/workspaceDisplayName';
import { getWorktreeBranchDisplayName } from '@/lib/worktreeDisplayName';
import {
  useExecutionFeedStore,
  retainExecutionFeed,
} from '@/lib/workflows/execution-feed';
import {
  buildWorkflowRunRows,
  mergeAutomationRuns,
} from '@/lib/workflows/run-feed';
import { pipelineLibraryKey } from '@/lib/workflows/library-projection';
import { pipelineEditLinkFromLocator } from '@/lib/workflows/edit-target';
import { pipelineInfoToDocumentLocator } from '@/lib/pipelineDocument';
import { openPipelineExecutionFromUi } from '@/lib/panels/open-pipeline-execution';
import { openAgentArtifactNavigation } from '@/components/chat/agent-artifact-navigation';
import { detectChatStoreSurface } from '@/stores/chat/surface';
import {
  triggerTitle,
  watcherStatusLabelWithFailure,
  watcherTargetDisplay,
} from '@/components/watchers/watcherDisplay';
import { visibleWatchers } from '@/components/watchers/watcherFilters';
import {
  buildLibraryRows,
  buildUpcomingEntries,
  filterActivitiesForScope,
  filterWatchersForScope,
  getAutomationNextRun,
  panelRunFeedPredicates,
  RUNS_MAX_ROWS,
  type AutomationsPanelScope,
} from '@/components/panels/automations/automations-panel-data';

/** Host-owned watcher management remains beside the desktop's management dialog. */
export const useWorkflowsPanelWatcherStore = create<{
  readonly selected: Readonly<Record<string, string | undefined>>;
  readonly select: (panelId: string, watcherId: string | undefined) => void;
}>((set) => ({
  selected: {},
  select: (panelId, watcherId): void =>
    set((state) => {
      if (state.selected[panelId] === watcherId) return state;
      const selected = { ...state.selected };
      if (watcherId === undefined) delete selected[panelId];
      else selected[panelId] = watcherId;
      return { selected };
    }),
}));

function scopeKey(scope: WorkflowsPanelScope): string {
  return JSON.stringify([
    scope.panelId,
    scope.projectId,
    scope.worktreeId,
    scope.worktreeOnly,
    scope.botView ?? 'runs-in',
  ]);
}

/**
 * A row's target for the panel (BOTS-19): left out when it is the panel's
 * own workspace, or unknown.
 */
function panelTarget(
  target: WorkflowTarget | undefined,
  ownProjectId: string,
  projectName: (projectId: string) => string | undefined,
): WorkflowsPanelTarget | undefined {
  if (target === undefined || target.kind === 'none') return undefined;
  if (target.kind === 'several') return { kind: 'several' };
  if (target.kind === 'bot')
    return botIdForProjectId(ownProjectId) === target.botId
      ? undefined
      : { kind: 'bot', botId: target.botId };
  if (target.projectId === ownProjectId) return undefined;
  const name = projectName(target.projectId);
  return {
    kind: 'project',
    projectId: target.projectId,
    ...(name === undefined ? {} : { name }),
  };
}

/** A schedule's "Added by" line (CAN-7409), as the Library words it. */
function scheduleMaker(
  addedBy: ScheduledActivityAddedBy | undefined,
  projectName: (projectId: string) => string | undefined,
): WorkflowsPanelMakerLine | undefined {
  if (addedBy === undefined) return undefined;
  if (addedBy.kind === 'person') return { line: 'added', by: { kind: 'you' } };
  if (addedBy.kind === 'bot')
    return { line: 'added', by: { kind: 'bot', botId: addedBy.botId } };
  const name =
    addedBy.projectId === undefined
      ? undefined
      : projectName(addedBy.projectId);
  return {
    line: 'added',
    by: { kind: 'agent', ...(name === undefined ? {} : { projectName: name }) },
  };
}

/** A workflow's "Made by" line (BOTS-17), as the Library words it. */
function pipelineMaker(
  madeBy: WorkflowCreatedByRow | undefined,
  projectName: (projectId: string) => string | undefined,
): WorkflowsPanelMakerLine | undefined {
  if (madeBy === undefined || madeBy.kind === 'system') return undefined;
  if (madeBy.kind === 'person') return { line: 'made', by: { kind: 'you' } };
  if (madeBy.kind === 'bot')
    return { line: 'made', by: { kind: 'bot', botId: madeBy.botId } };
  const projectId =
    madeBy.kind === 'web_mcp' ? undefined : madeBy.chat?.projectId;
  const name = projectId === undefined ? undefined : projectName(projectId);
  return {
    line: 'made',
    by: { kind: 'agent', ...(name === undefined ? {} : { projectName: name }) },
  };
}

function rowPlace(
  target: WorkflowsPanelTarget | undefined,
  maker: WorkflowsPanelMakerLine | undefined,
): WorkflowsPanelRowPlace {
  return {
    ...(target === undefined ? {} : { target }),
    ...(maker === undefined ? {} : { maker }),
  };
}

const NO_WORKFLOW_TARGETS: ReadonlyMap<string, WorkflowTarget> = new Map();
const NO_WORKFLOW_MAKERS: ReadonlyMap<string, WorkflowCreatedByRow> = new Map();

/**
 * Who made a workflow, as the scope rules read a schedule's "added by"
 * (CAN-7371): an agent's chat names its project; the app itself, or an
 * unknown maker, places it nowhere.
 */
function workflowMakerAddedBy(
  madeBy: WorkflowCreatedByRow | undefined,
): ScheduledActivityAddedBy | undefined {
  if (madeBy === undefined || madeBy.kind === 'system') return undefined;
  if (madeBy.kind === 'person') return { kind: 'person' };
  if (madeBy.kind === 'bot') return { kind: 'bot', botId: madeBy.botId };
  const projectId =
    madeBy.kind === 'web_mcp' ? undefined : madeBy.chat?.projectId;
  return projectId === undefined
    ? { kind: 'agent' }
    : { kind: 'agent', projectId };
}

/**
 * Existing renderer stores/IPC only, plus the Orchestrator window's route to
 * the main window for a new Bot workflow draft (CAN-7371).
 */
export function createDesktopWorkflowsPanelClient(): WorkflowsPanelClient {
  // A scope-toggle resubscription retains the same checkout read, as the old
  // hook did. A genuine unmount releases it; reopening discovers afresh.
  const checkouts = new Map<
    string,
    {
      pipelines: readonly PipelineInfo[];
      cwd: string | undefined;
      readonly listeners: Set<() => void>;
    }
  >();
  const dispatchers = new Map<string, (intent: WorkflowsPanelIntent) => void>();
  return {
    dispatch: (scope, intent): void =>
      dispatchers.get(scopeKey(scope))?.(intent),
    subscribe: (request, listener): (() => void) => {
      let disposed = false;
      const checkoutKey = JSON.stringify([
        request.panelId,
        request.projectId,
        request.worktreeId,
      ]);
      let checkout = checkouts.get(checkoutKey);
      if (checkout === undefined) {
        checkout = { pipelines: [], cwd: undefined, listeners: new Set() };
        checkouts.set(checkoutKey, checkout);
        const source = checkout;
        void (async (): Promise<void> => {
          try {
            const path = await window.api.getWorktreePath({
              projectId: request.projectId,
              worktreeId: request.worktreeId,
            });
            if (checkouts.get(checkoutKey) !== source) return;
            if (path) {
              const result = await window.pipelines.discoverProject(path);
              if (checkouts.get(checkoutKey) !== source) return;
              source.cwd = path;
              source.pipelines =
                result.success && result.data ? result.data : [];
            }
          } catch (error) {
            // Failed discovery still lists no project workflows, as before.
            reportClientAppError(error);
          }
          source.listeners.forEach((notify) => notify());
        })();
      }
      const projectPipelines = checkout;
      let now = new Date();
      let botsEnabled = getLabsFeatureEnabled(BOTS_EXPERIMENT_ID);
      // Where each schedule runs (CAN-8107), read as the Library reads it:
      // the store lists without targets, so one `automations.list` per list
      // change. A failed read shows no targets rather than stale ones.
      let workflowTargets = NO_WORKFLOW_TARGETS;
      let targetsFor: ScheduledActivity[] | undefined;
      // Who made each user workflow, by pipeline ID (CAN-7371), read as the
      // Library reads its "Made by" line: a workflow's schedule carries no
      // maker of its own. A failed read knows no makers rather than stale ones.
      let workflowMakers = NO_WORKFLOW_MAKERS;
      const readWorkflowMakers = (activities: ScheduledActivity[]): void => {
        if (
          !activities.some(
            (activity) => activity.workflowSchedule !== undefined,
          )
        ) {
          workflowMakers = NO_WORKFLOW_MAKERS;
          return;
        }
        const pipelines = window.pipelines;
        if (pipelines === undefined) return;
        pipelines.list().then(
          (result) => {
            if (disposed || targetsFor !== activities) return;
            const next = new Map<string, WorkflowCreatedByRow>();
            for (const pipeline of result.success ? (result.data ?? []) : []) {
              if (pipeline.source === 'user' && pipeline.madeBy !== undefined)
                next.set(pipeline.id, pipeline.madeBy);
            }
            workflowMakers = next;
            publish();
          },
          (error: unknown) => {
            if (disposed || targetsFor !== activities) return;
            reportClientAppError(error);
            workflowMakers = NO_WORKFLOW_MAKERS;
            publish();
          },
        );
      };
      const workflowMakerOf = (
        activity: ScheduledActivity,
      ): WorkflowCreatedByRow | undefined => {
        const pipelineId = activity.workflowSchedule?.pipelineId;
        return pipelineId === undefined
          ? undefined
          : workflowMakers.get(pipelineId);
      };
      const readTargets = (activities: ScheduledActivity[]): void => {
        if (targetsFor === activities) return;
        targetsFor = activities;
        readWorkflowMakers(activities);
        const api = window.api?.automations;
        if (api === undefined) return;
        api.list({ includeWorkflowTargets: true }).then(
          (response) => {
            if (disposed || targetsFor !== activities) return;
            const next = new Map<string, WorkflowTarget>();
            for (const entry of response.activities) {
              if (entry.target !== undefined) next.set(entry.id, entry.target);
            }
            workflowTargets = next;
            publish();
          },
          (error: unknown) => {
            if (disposed || targetsFor !== activities) return;
            reportClientAppError(error);
            workflowTargets = NO_WORKFLOW_TARGETS;
            publish();
          },
        );
      };
      // Portable opaque keys: the desktop file locator never leaves this adapter.
      const pipelineKeys = new Map<string, string>();
      const pipelineKey = (pipeline: PipelineInfo): string => {
        const locator = pipelineLibraryKey(pipeline);
        const existing = pipelineKeys.get(locator);
        if (existing !== undefined) return existing;
        const key = `pipeline:project:${pipelineKeys.size}`;
        pipelineKeys.set(locator, key);
        return key;
      };
      const publish = (): void => {
        if (disposed) return;
        const automations = useAutomationsStore.getState();
        const watchers = useAppAdvisorWatchersStore.getState();
        const projects = useProjectsStore.getState().projects;
        const executionFeed = useExecutionFeedStore.getState();
        const project = projects.find(
          (entry) => entry.id === request.projectId,
        );
        const isCowork =
          project?.type === 'cowork' || isCoworkChatTarget(request.projectId);
        const ownBotId = botIdForProjectId(request.projectId);
        const projectName = (id: string): string | undefined => {
          const item = projects.find((entry) => entry.id === id);
          return item ? getWorkspaceDisplayName(item) : undefined;
        };
        if (automations.hydrated) readTargets(automations.activities);
        const scope: AutomationsPanelScope = {
          projectId: request.projectId,
          worktreeId: request.worktreeId,
          worktreeOnly: isCowork ? false : request.worktreeOnly,
          // BOTS-19: Bot workflows join the scope only with the experiment on.
          ...(botsEnabled
            ? {
                bots: {
                  targetOf: (activity: ScheduledActivity) =>
                    workflowTargets.get(activity.id),
                  workflowMakerOf: (activity: ScheduledActivity) =>
                    workflowMakerAddedBy(workflowMakerOf(activity)),
                  view: request.botView ?? 'runs-in',
                },
              }
            : {}),
        };
        const placeOfActivity = (
          activity: ScheduledActivity,
        ): WorkflowsPanelRowPlace =>
          rowPlace(
            panelTarget(
              workflowTargets.get(activity.id),
              request.projectId,
              projectName,
            ),
            // A workflow's schedule names who made the workflow, as its
            // Library row does.
            scheduleMaker(activity.addedBy, projectName) ??
              pipelineMaker(workflowMakerOf(activity), projectName),
          );
        const activitiesById = new Map(
          automations.activities.map((activity) => [activity.id, activity]),
        );
        const worktree =
          project && project.type !== 'cowork'
            ? project.worktrees.find((entry) =>
                isSavedReferenceOfWorktreeRow(entry, request.worktreeId),
              )
            : undefined;
        const scopedActivities = filterActivitiesForScope(
          automations.activities,
          scope,
        );
        const scopedWatchers = filterWatchersForScope(
          visibleWatchers(watchers.watchers),
          scope,
          automations.activities,
        );
        const selectedWatcher =
          useWorkflowsPanelWatcherStore.getState().selected[request.panelId];
        if (
          selectedWatcher !== undefined &&
          ![
            ...scopedWatchers,
            ...filterWatchersForScope(
              watchers.completedWatchers,
              scope,
              automations.activities,
            ),
          ].some((watcher) => watcher.id === selectedWatcher)
        ) {
          useWorkflowsPanelWatcherStore
            .getState()
            .select(request.panelId, undefined);
        }
        const library = buildLibraryRows({
          activities: scopedActivities,
          pipelines: projectPipelines.pipelines,
          watchers: scopedWatchers,
          typeFilter: 'all',
          search: '',
        });
        const seen = new Set<string>();
        const allWatchers = [
          ...watchers.watchers,
          ...watchers.completedWatchers,
        ].filter((watcher) => {
          if (seen.has(watcher.id)) return false;
          seen.add(watcher.id);
          return true;
        });
        const runs = buildWorkflowRunRows({
          activities: automations.activities,
          runs: mergeAutomationRuns(automations.recentRuns),
          executions: executionFeed.executions,
          executionsKnown:
            executionFeed.loaded &&
            !executionFeed.loading &&
            executionFeed.error === null,
          watchers: allWatchers,
          ...panelRunFeedPredicates(scope, automations.activities),
          // The panel renders no row actions or destinations. The row builder's
          // status/folding/name/sort logic is still the page's existing projection.
          executionActions: () => [],
          automationRunResult: () => ({ available: true }),
          names: {
            project: projectName,
            worktree: () => undefined,
            chat: () => undefined,
            bot: () => undefined,
            watcherDestination: () => undefined,
          },
        }).slice(0, RUNS_MAX_ROWS);
        const loadErrors = [automations.error, watchers.error].filter(
          (message): message is string => Boolean(message),
        );
        const snapshot: WorkflowsPanelSnapshot = {
          workspaceLabel: project
            ? getWorkspaceDisplayName(project)
            : request.projectId,
          worktreeLabel: worktree
            ? getWorktreeBranchDisplayName({
                rawBranch: worktree.branchName,
                worktreeName: worktreeNameOf(worktree),
                hasMultipleBranches: false,
                getBranchDisplayName: (branch) => branch,
              })
            : request.worktreeId,
          hasWorktrees: !isCowork,
          // BOTS-19: New workflow in a Bot workspace comes with the Bots
          // experiment; every other workspace always had it.
          canCreate: ownBotId === null || botsEnabled,
          workspace:
            ownBotId !== null
              ? { kind: 'bot', botId: ownBotId }
              : {
                  kind: 'project',
                  badge:
                    project === undefined || project.type === 'cowork'
                      ? 'cowork'
                      : project.type === 'multi-repo'
                        ? 'multi-repo'
                        : 'single-repo',
                  ...(project?.color !== undefined
                    ? { color: project.color }
                    : {}),
                  ...(project?.type === 'multi-repo' && project.temporary
                    ? { temporary: true }
                    : {}),
                },
          botViews: ownBotId !== null && botsEnabled,
          now: now.getTime(),
          upcoming: buildUpcomingEntries(scopedActivities, now).map(
            (entry) => ({
              ...placeOfActivity(entry.activity),
              key: entry.key,
              activityId: entry.activity.id,
              name: entry.activity.name || 'Untitled workflow',
              occursAt: entry.occursAt.getTime(),
              withinSoonWindow: entry.withinSoonWindow,
            }),
          ),
          library: library.map((row): WorkflowsPanelLibraryRow => {
            if (row.kind === 'automation') {
              const next = getAutomationNextRun(row.activity, new Date());
              return {
                ...placeOfActivity(row.activity),
                key: `automation-${row.activity.id}`,
                id: row.activity.id,
                kind: row.kind,
                name: row.activity.name || 'Untitled workflow',
                searchName: row.activity.name,
                trigger: getAutomationTriggerLabel(row.activity.schedule),
                status: row.activity.sharedPipelineReview
                  ? 'Review needed'
                  : !row.activity.enabled
                    ? 'Disabled'
                    : next
                      ? next.toLocaleString()
                      : 'Enabled',
                reviewNeeded: Boolean(row.activity.sharedPipelineReview),
              };
            }
            if (row.kind === 'pipeline')
              return {
                ...rowPlace(
                  undefined,
                  pipelineMaker(row.pipeline.madeBy, projectName),
                ),
                key: pipelineKey(row.pipeline),
                id: row.pipeline.id,
                kind: row.kind,
                name: row.pipeline.name || 'Untitled workflow',
                searchName: row.pipeline.name,
                trigger: describePipelineTriggers(
                  pipelineTriggerKinds(row.pipeline.triggerTypes ?? []),
                ),
                status: '',
              };
            const target = watcherTargetDisplay(row.watcher.target);
            return {
              key: `watcher-${row.watcher.id}`,
              id: row.watcher.id,
              kind: row.kind,
              name: row.watcher.label,
              searchName: row.watcher.label,
              trigger: triggerTitle(row.watcher.trigger),
              status: watcherStatusLabelWithFailure(
                row.watcher.status,
                row.watcher.failureKind,
              ),
              title: `${target.title} — ${target.subtitle}`,
            };
          }),
          runs: runs.map((row) => {
            const activity =
              row.kind === 'automation'
                ? activitiesById.get(row.activityId)
                : undefined;
            return {
              ...(activity !== undefined ? placeOfActivity(activity) : {}),
              key: row.key,
              name: row.name,
              kind: row.kind,
              status: row.status,
              ...(row.startedAt !== undefined
                ? { startedAt: row.startedAt }
                : {}),
              ...(row.endedAt !== undefined ? { endedAt: row.endedAt } : {}),
            };
          }),
          loadErrors,
          loading:
            loadErrors.length === 0 &&
            (automations.loading ||
              watchers.loading ||
              !automations.hydrated ||
              !watchers.hydrated),
          runsLoading: !executionFeed.loaded || !automations.hydrated,
          runsError: executionFeed.error,
        };
        // The Orchestrator window is its own renderer with no Workflows
        // editor: its panel opens the editor and drafts in the main window
        // (CAN-7371). Pop-outs share the main renderer and stay local.
        const inOrchestratorWindow = detectChatStoreSurface() === 'app-advisor';
        const openActivity = (id: string): void => {
          if (inOrchestratorWindow) {
            void openAgentArtifactNavigation({
              kind: 'automation_editor',
              activityId: id,
              section: 'runs',
            });
            return;
          }
          useNavigationStore
            .getState()
            .openAutomationEdit({ activityId: id, section: 'runs' });
        };
        const openWatcher = (id: string): void =>
          useWorkflowsPanelWatcherStore.getState().select(request.panelId, id);
        dispatchers.set(scopeKey(request), (intent): void => {
          switch (intent.kind) {
            case 'retry':
              if (!automations.hydrated || automations.error)
                void useAutomationsStore.getState().hydrate();
              if (!watchers.hydrated || watchers.error)
                void useAppAdvisorWatchersStore.getState().hydrate();
              return;
            case 'retry-runs':
              void useExecutionFeedStore.getState().load();
              return;
            case 'create':
              if (!snapshot.canCreate) return;
              automations.clearMutationError();
              if (inOrchestratorWindow && ownBotId !== null) {
                window.api.appAdvisor
                  .openWorkflowDraft({ botId: ownBotId })
                  .catch(reportClientAppError);
                return;
              }
              useNavigationStore.getState().openAutomationDraft(
                ownBotId !== null
                  ? { botId: ownBotId }
                  : {
                      projectId: request.projectId,
                      isCowork,
                      ...(!isCowork
                        ? { existingWorktreeId: request.worktreeId }
                        : {}),
                    },
              );
              return;
            case 'activity':
              openActivity(intent.id);
              return;
            case 'library': {
              const row = library.find((entry) =>
                entry.kind === 'pipeline'
                  ? pipelineKey(entry.pipeline) === intent.key
                  : `${entry.kind}-${entry.kind === 'automation' ? entry.activity.id : entry.watcher.id}` ===
                    intent.key,
              );
              if (!row) return;
              if (row.kind === 'automation') openActivity(row.activity.id);
              else if (row.kind === 'watcher') openWatcher(row.watcher.id);
              else if (inOrchestratorWindow)
                void openAgentArtifactNavigation({
                  kind: 'pipeline_editor',
                  pipelineId: row.pipeline.id,
                  source: 'project',
                  projectId: request.projectId,
                  worktreeId: request.worktreeId,
                });
              else
                useNavigationStore.getState().openPipelineEdit({
                  ...pipelineEditLinkFromLocator(
                    pipelineInfoToDocumentLocator(
                      row.pipeline,
                      projectPipelines.cwd,
                    ),
                  ),
                  worktree: {
                    projectId: request.projectId,
                    worktreeId: request.worktreeId,
                  },
                });
              return;
            }
            case 'run': {
              const row = runs.find((entry) => entry.key === intent.key);
              if (!row) return;
              if (row.kind === 'watcher') {
                openWatcher(row.watcherId);
                return;
              }
              const executionId =
                row.kind === 'pipeline'
                  ? row.summary.id
                  : row.linkedExecutionId !== undefined &&
                      executionFeed.executions.some(
                        (entry) => entry.id === row.linkedExecutionId,
                      )
                    ? row.linkedExecutionId
                    : undefined;
              if (executionId !== undefined)
                void openPipelineExecutionFromUi({ executionId });
              else if (
                row.kind === 'automation' &&
                automations.activities.some(
                  (entry) => entry.id === row.activityId,
                )
              )
                openActivity(row.activityId);
              return;
            }
          }
        });
        listener(snapshot);
      };
      const subscriptions = [
        useAutomationsStore.subscribe((state, previous) => {
          if (
            state.activities !== previous.activities ||
            state.recentRuns !== previous.recentRuns ||
            state.loading !== previous.loading ||
            state.hydrated !== previous.hydrated ||
            state.error !== previous.error
          )
            publish();
        }),
        useAppAdvisorWatchersStore.subscribe((state, previous) => {
          if (
            state.watchers !== previous.watchers ||
            state.completedWatchers !== previous.completedWatchers ||
            state.loading !== previous.loading ||
            state.hydrated !== previous.hydrated ||
            state.error !== previous.error
          )
            publish();
        }),
        useProjectsStore.subscribe((state, previous) => {
          if (state.projects !== previous.projects) publish();
        }),
        useExecutionFeedStore.subscribe((state, previous) => {
          if (
            state.executions !== previous.executions ||
            state.loaded !== previous.loaded ||
            state.loading !== previous.loading ||
            state.error !== previous.error
          )
            publish();
        }),
        subscribeLabsFeature(BOTS_EXPERIMENT_ID, (enabled) => {
          botsEnabled = enabled;
          publish();
        }),
        useAutomationsStore.getState().subscribeBridge(),
        useAppAdvisorWatchersStore.getState().subscribeBridge(),
        retainExecutionFeed(),
      ];
      const hydrate = (): void => {
        const automations = useAutomationsStore.getState();
        const watchers = useAppAdvisorWatchersStore.getState();
        if (!automations.hydrated && !automations.loading)
          void automations.hydrate();
        if (!watchers.hydrated && !watchers.loading) void watchers.hydrate();
      };
      hydrate();
      let interval: ReturnType<typeof setInterval> | undefined;
      const tick = (): void => {
        now = new Date();
        publish();
      };
      const timeout = setTimeout(
        () => {
          tick();
          interval = setInterval(tick, 60_000);
        },
        60_000 - (Date.now() % 60_000),
      );
      projectPipelines.listeners.add(publish);
      publish();
      return (): void => {
        disposed = true;
        subscriptions.forEach((unsubscribe) => unsubscribe());
        clearTimeout(timeout);
        if (interval !== undefined) clearInterval(interval);
        dispatchers.delete(scopeKey(request));
        projectPipelines.listeners.delete(publish);
        queueMicrotask(() => {
          if (
            projectPipelines.listeners.size === 0 &&
            checkouts.get(checkoutKey) === projectPipelines
          )
            checkouts.delete(checkoutKey);
        });
      };
    },
  };
}
