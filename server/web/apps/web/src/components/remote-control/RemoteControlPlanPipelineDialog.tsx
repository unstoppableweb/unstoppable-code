'use client';

import { DialogActionFooter } from '@canopy/ui-shared/components';
import {
  PipelineSourceLabel,
  pipelineOriginLabel,
} from '@canopy/ui-shared/components/EntrySourceLabel';

/**
 * Plan → pipeline dispatch picker for Remote Control (CAN-3019).
 *
 * Desktop's Plans card and plan approval bar both offer Execute > Pipeline; this
 * is the portal equivalent. It lists only pipelines declaring a `plan_ready`
 * trigger, prompts for that trigger's declared inputs through the same helpers
 * New Task uses, and dispatches one `portal.pipeline.run` carrying the plan text
 * plus the tracked `planId` so the executor materializes the writable plan file
 * and writes pipeline edits back onto the plan.
 *
 * The list merges live pipeline state with the synced-inventory descriptors the
 * shell already loads (CAN-2830), the same way the rail and New Task do. Live
 * rows win on a scoped-id collision. Reading live state alone showed an empty
 * picker on any worktree that has never been snapshotted — which is most of
 * them, since the live `pipeline` entity is only ever pushed by a full
 * worktree-scoped snapshot.
 *
 * Shared (cloud) pipelines join the list in CAN-3021. They arrive through the
 * same synced-inventory document as everything else — the desktop, already
 * signed into Canopy Cloud, produces them — but their list row carries no
 * trigger inputs, because the cloud list API returns no YAML to read them
 * from. So a shared row hydrates its inputs on select through one
 * `portal.pipeline.get`, the same lazy fetch the desktop's `PipelineTriggerModal`
 * performs. Package readiness is checked by the desktop at dispatch, not
 * projected onto every row.
 */
import { LoadingSpinner } from '@canopy/ui-shared/primitives/LoadingSpinner';
import { Tooltip } from '@canopy/ui-shared/primitives/Tooltip';
import { useDeferredValue, useMemo, useRef, useState, type JSX } from 'react';
import { DialogModal } from '@canopy/ui-shared';
import {
  Button,
  ChoiceList,
  ChoiceField,
  ErrorBanner,
  SearchField,
  SegmentedControl,
  SyncedInventoryPausedNotice,
} from '@canopy/ui-shared/components';
import { projectRemoteControlPipelineMetadata } from '@canopy/protocol/remote-control/shell';
import type {
  RemoteControlPipelineInputDefinition,
  RemoteControlPipelineOrigin,
  RemoteControlPlan,
} from '@canopy/protocol/remote-control/shell';
import {
  buildInputPayload,
  initializeInputValues,
  PipelineInputField,
  validateInputValues,
  visibleInputDefinitions,
} from '@canopy/ui-app/workflows';
import { supportsWorktreeExecution } from './remote-control-pipeline-scopes';
import {
  buildPipelineRunCommand,
  isSharedRemoteControlPipeline,
  listPipelinesForTarget,
  type PipelineListEntry,
} from './pipeline-commands';
import type { SyncedInventoryPause } from '@/lib/desktop-inventory/synced-inventory-client';
import type { RemoteControlPanelProps } from './remote-control-panel-stub';
import type {
  RemoteControlPipelineDescriptorEntity,
  RemoteControlSessionShellState,
} from './remote-control-types';

type SendCommand = NonNullable<RemoteControlPanelProps['onSendCommand']>;

/** Stable default so an omitted prop cannot re-run the filter memo. */
const EMPTY_SYNCED_PIPELINES: readonly RemoteControlPipelineDescriptorEntity[] =
  [];

const ORIGIN_ORDER: readonly RemoteControlPipelineOrigin[] = [
  'bundled',
  'user',
  'project',
  'shared',
];

/** Trigger inputs hydrated from the desktop, keyed by pipeline id. */
type HydratedInputs = ReadonlyMap<
  string,
  Record<string, RemoteControlPipelineInputDefinition>
>;

/**
 * A desktop that predates `origin` sends nothing; treat it as project.
 *
 * A shared row is recognized by its id even when `origin` is absent, so the
 * whole file agrees on what "shared" means: the filter tabs, the source label, and
 * the hydration gate. Without the id check a row that lost its origin in
 * projection would hydrate correctly (the gate uses
 * `isSharedRemoteControlPipeline`) while rendering under the Project tab with a
 * Project label.
 */
function originOf(
  pipeline: RemoteControlPipelineDescriptorEntity,
): RemoteControlPipelineOrigin {
  if (isSharedRemoteControlPipeline(pipeline)) return 'shared';
  return pipeline.origin ?? 'project';
}

function matchesSearch(
  pipeline: RemoteControlPipelineDescriptorEntity,
  needle: string,
): boolean {
  if (needle.length === 0) return true;
  // Name and description, the two fields the desktop modal matches on.
  return (
    pipeline.name.toLowerCase().includes(needle) ||
    (pipeline.description ?? '').toLowerCase().includes(needle)
  );
}

export interface RemoteControlPlanPipelineDialogProps {
  readonly state: RemoteControlSessionShellState;
  readonly plan: RemoteControlPlan;
  readonly workspaceLocalId: string;
  readonly worktreeLocalId: string;
  readonly onSendCommand: SendCommand;
  readonly onClose: () => void;
  /** Synced-inventory descriptors from the shell; live rows still win. */
  readonly syncedPipelines?: readonly RemoteControlPipelineDescriptorEntity[];
  /**
   * Set while the synced computer has paused syncing (CAN-7262). The notice
   * shows only when a listed workflow came from the synced inventory.
   */
  readonly syncPause?: SyncedInventoryPause | null;
}

/**
 * Descriptors for this target that declare a `plan_ready` trigger.
 *
 * The one caller that opts into shared/cloud rows (CAN-3021): handing a
 * finished plan to a team's shared pipeline is the surface they were opened up
 * for.
 */
export function selectPlanReadyPipelines(
  state: RemoteControlSessionShellState,
  workspaceLocalId: string,
  worktreeLocalId: string,
  syncedPipelines: readonly RemoteControlPipelineDescriptorEntity[] = [],
): RemoteControlPipelineDescriptorEntity[] {
  return selectPlanReadyPipelineEntries(
    state,
    workspaceLocalId,
    worktreeLocalId,
    syncedPipelines,
  ).map((entry) => entry.pipeline);
}

/**
 * {@link selectPlanReadyPipelines} as list entries, so the dialog can tell
 * whether any listed workflow came from the synced inventory (CAN-7262).
 */
function selectPlanReadyPipelineEntries(
  state: RemoteControlSessionShellState,
  workspaceLocalId: string,
  worktreeLocalId: string,
  syncedPipelines: readonly RemoteControlPipelineDescriptorEntity[],
): PipelineListEntry[] {
  return (
    listPipelinesForTarget(
      state,
      { workspaceLocalId, worktreeLocalId },
      syncedPipelines,
      { includeShared: true },
    )
      .filter(({ pipeline }) => pipeline.triggerTypes?.includes('plan_ready'))
      // Dispatch always sends `scope: 'worktree'`, so a pipeline that cannot run
      // in one must not be offered — `RemoteControlNewTaskView` filters its own list the
      // same way. This matters more for shared rows than for local ones: they
      // carry explicit cloud `scopes`, so a `global`-only share would otherwise
      // be listed here and then dispatched into a scope it never declared.
      .filter(({ pipeline }) => supportsWorktreeExecution(pipeline.scopes))
      .sort((a, b) => a.pipeline.name.localeCompare(b.pipeline.name))
  );
}

export function RemoteControlPlanPipelineDialog({
  state,
  plan,
  workspaceLocalId,
  worktreeLocalId,
  onSendCommand,
  onClose,
  syncedPipelines = EMPTY_SYNCED_PIPELINES,
  syncPause = null,
}: RemoteControlPlanPipelineDialogProps): JSX.Element {
  const entries = useMemo(
    () =>
      selectPlanReadyPipelineEntries(
        state,
        workspaceLocalId,
        worktreeLocalId,
        syncedPipelines,
      ),
    [state, workspaceLocalId, worktreeLocalId, syncedPipelines],
  );
  const pipelines = useMemo(
    () => entries.map((entry) => entry.pipeline),
    [entries],
  );
  // A live list is current and an empty one has nothing to be out of date,
  // so the notice needs a pause and at least one synced row (CAN-7262).
  const shownSyncPause = entries.some((entry) => entry.fromSyncedInventory)
    ? syncPause
    : null;
  const [search, setSearch] = useState('');
  const [originFilter, setOriginFilter] =
    useState<RemoteControlPipelineOrigin | null>(null);
  // Typing paints before the filtered list re-renders, as UnifiedTable does.
  const deferredSearch = useDeferredValue(search);
  // Only offer a tab the list can actually fill, and only when there is a
  // choice to make — a single-origin list needs no filter row.
  const originsPresent = useMemo(
    () =>
      ORIGIN_ORDER.filter((origin) =>
        pipelines.some((pipeline) => originOf(pipeline) === origin),
      ),
    [pipelines],
  );
  const visiblePipelines = useMemo(() => {
    const needle = deferredSearch.trim().toLowerCase();
    return pipelines.filter(
      (pipeline) =>
        (originFilter === null || originOf(pipeline) === originFilter) &&
        matchesSearch(pipeline, needle),
    );
  }, [pipelines, originFilter, deferredSearch]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [values, setValues] = useState<Record<string, string>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [dispatching, setDispatching] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  // Shared/cloud rows carry no trigger inputs on the list row — their list
  // source has no YAML to read them from — so they are fetched once, at the
  // moment of selection, exactly as the desktop modal does (CAN-3021). A Map
  // rather than a record so a pipeline named `__proto__` cannot read through
  // to the prototype, and so "hydrated to no inputs" is distinguishable from
  // "not hydrated yet".
  const [hydratedInputs, setHydratedInputs] = useState<HydratedInputs>(
    () => new Map(),
  );
  const [hydratingId, setHydratingId] = useState<string | null>(null);
  // Which row the user is looking at *now*, readable from an in-flight fetch's
  // continuation. Selecting a second shared row before the first resolves must
  // not have the first one seed the second one's form.
  const selectedIdRef = useRef<string | null>(null);
  /**
   * Ids with a hydration fetch currently in flight.
   *
   * `hydratingId` holds only the NEWEST fetch, so it cannot answer "is there
   * already one running for this row". Select A, select B before A resolves,
   * then select A again: `hydratingId` is now B, so a second fetch for A goes
   * out while the first is still pending — and when the slow one finally lands
   * it re-seeds `values`, discarding whatever the user has typed in the
   * meantime. A fetch hanging until the small-RPC timeout is the documented
   * disconnected-desktop case, so this interleaving is reachable, not
   * theoretical. Tracking every in-flight id means at most one fetch per row
   * exists at a time, which removes the stale writer entirely rather than
   * trying to detect it afterwards.
   */
  const inFlightHydrationsRef = useRef<Set<string>>(new Set());

  const selected = pipelines.find(
    (pipeline) => (pipeline.pipelineId ?? pipeline.localId) === selectedId,
  );
  const hydratedForSelected =
    selectedId === null ? undefined : hydratedInputs.get(selectedId);
  const definitions = useMemo(
    () =>
      visibleInputDefinitions(hydratedForSelected ?? selected?.planReadyInputs),
    [hydratedForSelected, selected],
  );
  // A shared row is only runnable once its inputs have been fetched: dispatching
  // an un-hydrated one would silently start a run missing every declared input.
  // Tested with `isSharedRemoteControlPipeline`, not `originOf`. This picker is the
  // one surface that opts in with `includeShared: true`, so nothing upstream
  // filters a shared row by id for it — and `origin` is droppable
  // (`projectRemoteControlPipelineMetadata` omits one it does not recognize). A
  // shared row arriving without `origin` would read as `'project'`, skip
  // hydration, and arm Run with every declared input missing.
  const awaitingHydration =
    selected !== undefined &&
    isSharedRemoteControlPipeline(selected) &&
    hydratedForSelected === undefined;
  // Scoped to the row on screen. A fetch for a row the user has since moved off
  // stays in flight — a disconnected desktop leaves it hanging until the
  // small-RPC timeout — and must not keep the spinner up or Run disabled for
  // whatever is selected now. A shared row that genuinely has not hydrated yet
  // is still held by `awaitingHydration`.
  const hydratingSelected = hydratingId !== null && hydratingId === selectedId;

  const hydrateSharedInputs = async (pipelineId: string): Promise<void> => {
    inFlightHydrationsRef.current.add(pipelineId);
    setHydratingId(pipelineId);
    try {
      // `portal.pipeline.get` is already a small-RPC command, so a successful
      // round trip resolves with a populated `result`. No new command type is
      // involved.
      const response = await onSendCommand({
        type: 'portal.pipeline.get',
        target: {
          workspaceLocalId,
          worktreeLocalId,
          pipelineLocalId: pipelineId,
        },
        payload: {
          pipelineId,
          projectId: workspaceLocalId,
          worktreeId: worktreeLocalId,
        },
      });
      if (selectedIdRef.current !== pipelineId) return;
      if (response.error !== undefined) {
        setFailure(response.error);
        return;
      }
      // A bare acknowledgement is a FAILURE here, not "this pipeline declares
      // no inputs". The browser commands route only turns a FAILED/EXPIRED
      // small-RPC completion into `error` for `portal.state.request`; every
      // other small RPC — this one included — comes back with neither `result`
      // nor `error`. So a desktop-side `not_found` (the cloud fetch failed, or
      // the pipeline was unshared), a desktop that dropped its connection, and
      // a wait that outran the small-RPC timeout all arrive looking identical.
      // Caching `{}` for any of them would arm Run and dispatch a shared
      // pipeline with every declared input missing.
      if (response.result === undefined) {
        setFailure('Could not load this workflow’s inputs. Try again.');
        return;
      }
      // The desktop cut the inputs to fit the result budget. That is a
      // hydration FAILURE, not "declares no inputs" — the field is absent
      // either way, and caching `{}` here would arm Run for a pipeline with
      // required inputs. Rare (it needs a pathologically large definition),
      // but silent without this marker.
      if (response.result.planReadyInputsOmitted === true) {
        setFailure('Could not load this workflow’s inputs. Try again.');
        return;
      }
      // `result` is an untyped record off the wire; the protocol's own
      // projector is what narrows it, and it drops anything malformed.
      const inputs =
        projectRemoteControlPipelineMetadata({
          planReadyInputs: response.result.planReadyInputs,
        }).planReadyInputs ?? {};
      setHydratedInputs((prev) => new Map(prev).set(pipelineId, inputs));
      setValues(initializeInputValues(visibleInputDefinitions(inputs)));
    } catch (error: unknown) {
      if (selectedIdRef.current !== pipelineId) return;
      setFailure(
        error instanceof Error
          ? error.message
          : 'Could not load this workflow’s inputs.',
      );
    } finally {
      inFlightHydrationsRef.current.delete(pipelineId);
      // Only the newest in-flight fetch owns the spinner.
      setHydratingId((prev) => (prev === pipelineId ? null : prev));
    }
  };

  const selectPipeline = (
    pipeline: RemoteControlPipelineDescriptorEntity,
  ): void => {
    const id = pipeline.pipelineId ?? pipeline.localId;
    selectedIdRef.current = id;
    setSelectedId(id);
    setErrors({});
    setFailure(null);
    const hydrated = hydratedInputs.get(id);
    if (
      isSharedRemoteControlPipeline(pipeline) &&
      hydrated === undefined &&
      !inFlightHydrationsRef.current.has(id)
    ) {
      // Re-clicking a row whose fetch failed retries it; that is the only
      // retry affordance this needs. An already in-flight fetch for this same
      // row is NOT retried — nothing is cached until it resolves, so without
      // this check a second click would issue a duplicate RPC whose late
      // arrival could overwrite values the user has already typed. The set is
      // cleared in `finally`, so a FAILED fetch stays retryable.
      setValues({});
      void hydrateSharedInputs(id);
      return;
    }
    setValues(
      initializeInputValues(
        visibleInputDefinitions(hydrated ?? pipeline.planReadyInputs),
      ),
    );
  };

  const dispatch = (): void => {
    if (!selected || dispatching || hydratingSelected || awaitingHydration) {
      return;
    }
    const inputErrors = validateInputValues(definitions, values);
    if (Object.keys(inputErrors).length > 0) {
      setErrors(inputErrors);
      return;
    }
    const inputs = buildInputPayload(definitions, values);
    setDispatching(true);
    setFailure(null);
    void onSendCommand(
      buildPipelineRunCommand(selected, workspaceLocalId, worktreeLocalId, {
        ...(inputs ? { inputs } : {}),
        ...(plan.localId ? { planId: plan.localId } : {}),
        eventName: 'plan_ready',
        eventData: {
          plan_ready: {
            plan_text: plan.content ?? '',
            ...(plan.localId ? { planId: plan.localId } : {}),
          },
        },
      }),
    )
      .then((result): void => {
        // A desktop-side rejection RESOLVES with an `error` field rather than
        // throwing (see `remote-control-shell`), so the reject path alone would close
        // this dialog on every `invalid_payload` the desktop's
        // `normalizeRemoteControlPipelineEvent` raises — "does not support
        // plan_ready", a missing plan body, an unknown pipeline — and report a
        // run that never started. Same handling as the pipeline-runs section.
        if (result.error !== undefined) {
          setDispatching(false);
          setFailure(result.error);
          return;
        }
        onClose();
      })
      .catch((error: unknown): void => {
        setDispatching(false);
        setFailure(
          error instanceof Error
            ? error.message
            : 'Could not start the workflow.',
        );
      });
  };

  return (
    <DialogModal
      inset="flush"
      onClose={onClose}
      title="Run a workflow"
      subtitle={plan.title}
      // Wide enough for a pipeline name, its origin badge, and a readable
      // slice of the description on one line; `md` truncated every row after
      // a few words.
      maxWidth="xl"
      dataTestId="remote-control-plan-pipeline-dialog"
      // The body owns its own scrolling so the footer stays pinned: with the
      // dialog's single scroll region, Run and Cancel scrolled away below a
      // long pipeline list.
      scrollableBody={false}
      trapFocus
    >
      <div className="flex min-h-0 flex-1 flex-col">
        {pipelines.length === 0 ? (
          <p
            className="px-6 py-4 text-s fg-secondary"
            data-testid="remote-control-plan-pipeline-empty"
          >
            No workflow in this worktree accepts a finished plan. Add a
            <code className="px-1">plan_ready</code>
            trigger to a workflow to run it from here.
          </p>
        ) : (
          <>
            <div
              className="flex flex-col gap-2 px-6 pt-4"
              data-testid="remote-control-plan-pipeline-controls"
            >
              {shownSyncPause ? (
                <SyncedInventoryPausedNotice
                  deviceName={shownSyncPause.deviceName}
                />
              ) : null}
              <SearchField
                value={search}
                onValueChange={setSearch}
                placeholder="Search workflows"
                aria-label="Search workflows"
                data-testid="remote-control-plan-pipeline-search"
              />

              {originsPresent.length > 1 && (
                <SegmentedControl<RemoteControlPipelineOrigin | 'all'>
                  label="Filter workflows by origin"
                  dataTestId="remote-control-plan-pipeline-filters"
                  width="content"
                  value={originFilter ?? 'all'}
                  options={[
                    {
                      value: 'all',
                      label: 'All',
                      dataTestId: 'remote-control-plan-pipeline-filter-all',
                    },
                    ...originsPresent.map((origin) => ({
                      value: origin,
                      label: pipelineOriginLabel(origin),
                      dataTestId: `remote-control-plan-pipeline-filter-${origin}`,
                    })),
                  ]}
                  onChange={(next) =>
                    setOriginFilter(next === 'all' ? null : next)
                  }
                />
              )}
            </div>

            <div
              className="min-h-0 flex-1 overflow-y-auto px-6 py-3"
              data-testid="remote-control-plan-pipeline-list-scroll"
            >
              {visiblePipelines.length === 0 ? (
                <p
                  className="text-s fg-secondary"
                  data-testid="remote-control-plan-pipeline-no-matches"
                >
                  No workflow matches that filter.
                </p>
              ) : (
                <ChoiceList kind="radio" aria-label="Workflows">
                  {visiblePipelines.map((pipeline) => {
                    const id = pipeline.pipelineId ?? pipeline.localId;
                    const active = id === selectedId;
                    const origin = originOf(pipeline);
                    return (
                      <ChoiceField
                        key={pipeline.localId}
                        layout="row"
                        kind="radio"
                        checked={active}
                        data-testid={`remote-control-plan-pipeline-option-${id}`}
                        onChange={() => selectPipeline(pipeline)}
                        // A radio fires no change when its chosen row is
                        // pressed again, and that press retries a failed
                        // input fetch (see `selectPipeline`).
                        onClick={
                          active ? () => selectPipeline(pipeline) : undefined
                        }
                        end={
                          <PipelineSourceLabel
                            data-testid="remote-control-plan-pipeline-origin"
                            audience={
                              origin === 'shared'
                                ? undefined
                                : pipeline.shareScope
                            }
                          >
                            {pipelineOriginLabel(origin)}
                          </PipelineSourceLabel>
                        }
                        label={
                          <>
                            <span className="block truncate font-medium">
                              {pipeline.name}
                            </span>
                            {pipeline.description && (
                              // Same as the desktop picker: the full
                              // description, only while the line clips it.
                              <Tooltip
                                whenClipped
                                label={pipeline.description}
                                replayBlock
                                className="mt-0.5 w-full"
                                allowShrink
                              >
                                <span className="block min-w-0 truncate text-xs fg-secondary">
                                  {pipeline.description}
                                </span>
                              </Tooltip>
                            )}
                          </>
                        }
                      />
                    );
                  })}
                </ChoiceList>
              )}

              {hydratingSelected && (
                <p
                  className="pt-4 flex items-center gap-2 text-s fg-secondary"
                  data-testid="remote-control-plan-pipeline-hydrating"
                >
                  <LoadingSpinner tone="secondary" sizePx={12} decorative />
                  Loading inputs…
                </p>
              )}

              {selected && Object.keys(definitions).length > 0 && (
                <div className="pt-4 flex flex-col gap-3">
                  {Object.entries(definitions).map(([name, definition]) => (
                    <PipelineInputField
                      key={name}
                      name={name}
                      definition={definition}
                      value={values[name] ?? ''}
                      {...(Object.hasOwn(errors, name) && errors[name]
                        ? { error: errors[name] }
                        : {})}
                      onChange={(next) =>
                        setValues((prev) => ({ ...prev, [name]: next }))
                      }
                    />
                  ))}
                </div>
              )}
            </div>
          </>
        )}

        <div className="px-6 pb-2 empty:hidden">
          <ErrorBanner
            errorSource="remote-control-plan-pipeline-error"
            className=""
            error={failure}
            testId="remote-control-plan-pipeline-error"
          />
        </div>

        <DialogActionFooter
          center
          data-testid="remote-control-plan-pipeline-footer"
        >
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="primary"
            disabled={
              !selected || dispatching || hydratingSelected || awaitingHydration
            }
            data-testid="remote-control-plan-pipeline-run"
            onClick={dispatch}
          >
            {dispatching ? 'Starting…' : 'Run'}
          </Button>
        </DialogActionFooter>
      </div>
    </DialogModal>
  );
}
