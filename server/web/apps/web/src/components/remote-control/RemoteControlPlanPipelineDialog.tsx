'use client';

import { DialogActionFooter } from '@canopy/ui-shared/components';
import {
  PipelineSourceLabel,
  pipelineOriginLabel,
} from '@canopy/ui-shared/components/EntrySourceLabel';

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

const EMPTY_SYNCED_PIPELINES: readonly RemoteControlPipelineDescriptorEntity[] =
  [];

const ORIGIN_ORDER: readonly RemoteControlPipelineOrigin[] = [
  'bundled',
  'user',
  'project',
  'shared',
];

type HydratedInputs = ReadonlyMap<
  string,
  Record<string, RemoteControlPipelineInputDefinition>
>;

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
  readonly syncedPipelines?: readonly RemoteControlPipelineDescriptorEntity[];
  readonly syncPause?: SyncedInventoryPause | null;
}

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

function selectPlanReadyPipelineEntries(
  state: RemoteControlSessionShellState,
  workspaceLocalId: string,
  worktreeLocalId: string,
  syncedPipelines: readonly RemoteControlPipelineDescriptorEntity[],
): PipelineListEntry[] {
  return listPipelinesForTarget(
    state,
    { workspaceLocalId, worktreeLocalId },
    syncedPipelines,
    { includeShared: true },
  )
    .filter(({ pipeline }) => pipeline.triggerTypes?.includes('plan_ready'))
    .filter(({ pipeline }) => supportsWorktreeExecution(pipeline.scopes))
    .sort((a, b) => a.pipeline.name.localeCompare(b.pipeline.name));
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
  const shownSyncPause = entries.some((entry) => entry.fromSyncedInventory)
    ? syncPause
    : null;
  const [search, setSearch] = useState('');
  const [originFilter, setOriginFilter] =
    useState<RemoteControlPipelineOrigin | null>(null);
  const deferredSearch = useDeferredValue(search);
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
  const [hydratedInputs, setHydratedInputs] = useState<HydratedInputs>(
    () => new Map(),
  );
  const [hydratingId, setHydratingId] = useState<string | null>(null);
  const selectedIdRef = useRef<string | null>(null);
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
  const awaitingHydration =
    selected !== undefined &&
    isSharedRemoteControlPipeline(selected) &&
    hydratedForSelected === undefined;
  const hydratingSelected = hydratingId !== null && hydratingId === selectedId;

  const hydrateSharedInputs = async (pipelineId: string): Promise<void> => {
    inFlightHydrationsRef.current.add(pipelineId);
    setHydratingId(pipelineId);
    try {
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
      if (response.result === undefined) {
        setFailure('Could not load this workflow’s inputs. Try again.');
        return;
      }
      if (response.result.planReadyInputsOmitted === true) {
        setFailure('Could not load this workflow’s inputs. Try again.');
        return;
      }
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
      maxWidth="xl"
      dataTestId="remote-control-plan-pipeline-dialog"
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
