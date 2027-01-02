import {
  artifactInventoryScope,
  observeArtifactPipelines,
  observeArtifactProjectPipelines,
  type ArtifactProjectIdentity,
} from '@/stores/agentArtifactInventoryStore';
import { useWorkspaceContextStore } from '@/stores/workspaceContextStore';
import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import type { PipelineInfo } from '@canopy/execution-engine/types/pipeline';
import type { ScheduledActivity } from '@canopy/desktop-shared/types';
import { workflowPageSchedules } from '@/lib/workflows/library-projection';
import { useAutomationsStore } from '@/stores/automationsStore';
import {
  onPipelineEnablementCommitted,
  readPipelineEnablement,
  setPipelineDisabled,
} from '@/lib/pipelineEnablement';
import {
  useSharedPipelineList,
  type SharedListFilters,
  type SharedCloudListState,
  type UseSharedPipelineListReturn,
} from './useSharedPipelineList';
import { useCanopyOrgProjectsEnabled } from '@/hooks/useCanopyOrgProjectsEnabled';
import { extractIpcErrorMessage } from '@/lib/errors';

interface UsePipelineListReturn {
  pipelines: PipelineInfo[];
  loading: boolean;
  error: string | null;
  refresh: () => Promise<void>;
  deletePipeline: (
    id: string,
    options?: { callerShowsFailure?: () => boolean },
  ) => Promise<boolean>;
  duplicatePipeline: (pipeline: PipelineInfo) => Promise<PipelineInfo | null>;

  disabledPipelineIds: Set<string>;
  setPipelineEnabled: (
    id: string,
    enabled: boolean,
    options?: PipelineEnabledOptions,
  ) => Promise<PipelineEnabledResult>;

  shared: UseSharedPipelineListReturn;
  deleteSharedPipeline: (
    remoteId: string,
    options?: { callerShowsFailure?: () => boolean },
  ) => Promise<boolean>;
  setSharedFilters: (filters: SharedListFilters) => void;
  refreshSharedList: () => Promise<void>;
  loadMoreShared: () => Promise<void>;
}

function workflowPagePipelineLeft(
  before: readonly ScheduledActivity[],
  after: readonly ScheduledActivity[],
): boolean {
  const remaining = workflowPageSchedules(after);
  for (const pipelineId of workflowPageSchedules(before).keys())
    if (!remaining.has(pipelineId)) return true;
  return false;
}

function getErrorMessage(err: unknown, fallback: string): string {
  return err instanceof Error ? err.message : fallback;
}

export interface PipelineEnabledOptions {
  readonly reportsFailure?: boolean;
}

export type PipelineEnabledResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly error: string };

export function usePipelineList(
  cwd?: string,
  artifactProject?: ArtifactProjectIdentity,
): UsePipelineListReturn {
  const artifactProjectId = artifactProject?.projectId;
  const artifactWorktreeId = artifactProject?.worktreeId;
  const artifactRepoId = artifactProject?.repoId;
  const [storedPipelines, setStoredPipelines] = useState<PipelineInfo[]>([]);
  const [projectPipelines, setProjectPipelines] = useState<PipelineInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [disabledPipelineIds, setDisabledPipelineIds] = useState<Set<string>>(
    () => new Set(),
  );
  const contextEnabled = useCanopyOrgProjectsEnabled();
  const contextGeneration = useWorkspaceContextStore((state) =>
    contextEnabled ? state.appliedGeneration : 0,
  );
  const refreshIdRef = useRef(0);

  const shared = useSharedPipelineList();

  useEffect(() => {
    let cancelled = false;
    const unsubscribe = onPipelineEnablementCommitted((ids) => {
      if (!cancelled) setDisabledPipelineIds(new Set(ids));
    });
    void readPipelineEnablement();
    return (): void => {
      unsubscribe();
      cancelled = true;
    };
  }, []);

  const setPipelineEnabled = useCallback(
    async (
      id: string,
      enabled: boolean,
      options?: PipelineEnabledOptions,
    ): Promise<PipelineEnabledResult> => {
      try {
        await setPipelineDisabled(id, !enabled);
        if (options?.reportsFailure !== true) setError(null);
        return { ok: true };
      } catch (err) {
        const message = extractIpcErrorMessage(err);
        if (options?.reportsFailure !== true) setError(message);
        return { ok: false, error: message };
      }
    },
    [],
  );

  const refresh = useCallback(async () => {
    const requestId = ++refreshIdRef.current;
    const artifactScope = artifactInventoryScope();
    observeArtifactPipelines(null);
    const projectIdentity =
      artifactProjectId && artifactWorktreeId
        ? {
            projectId: artifactProjectId,
            worktreeId: artifactWorktreeId,
            repoId: artifactRepoId,
          }
        : undefined;
    if (projectIdentity) observeArtifactProjectPipelines(null, projectIdentity);
    setLoading(true);
    setError(null);
    try {
      const [storedResult, projectResult] = await Promise.all([
        window.pipelines.list(),
        cwd
          ? window.pipelines.discoverProject(cwd)
          : Promise.resolve({
              success: true,
              data: [],
            }),
      ]);

      if (
        requestId !== refreshIdRef.current ||
        (contextEnabled &&
          useWorkspaceContextStore.getState().appliedGeneration !==
            contextGeneration)
      )
        return;

      const errors: string[] = [];

      if (storedResult.success && storedResult.data) {
        setStoredPipelines(storedResult.data);
        observeArtifactPipelines(storedResult.data, artifactScope);
      } else {
        setStoredPipelines([]);
        errors.push(storedResult.error || 'Failed to load workflows');
      }

      if (projectResult.success && projectResult.data) {
        setProjectPipelines(projectResult.data);
        if (projectIdentity && cwd)
          observeArtifactProjectPipelines(
            projectResult.data,
            projectIdentity,
            artifactScope,
          );
      } else {
        setProjectPipelines([]);
        if (cwd) {
          const projectError =
            'error' in projectResult && typeof projectResult.error === 'string'
              ? projectResult.error
              : undefined;
          errors.push(projectError || 'Failed to load project workflows');
        }
      }

      if (errors.length > 0) {
        setError(errors.join(' '));
      }
    } catch (err) {
      if (
        requestId !== refreshIdRef.current ||
        (contextEnabled &&
          useWorkspaceContextStore.getState().appliedGeneration !==
            contextGeneration)
      )
        return;
      setError(getErrorMessage(err, 'Failed to load workflows'));
    } finally {
      if (requestId === refreshIdRef.current) {
        setLoading(false);
      }
    }
  }, [
    cwd,
    contextEnabled,
    contextGeneration,
    artifactProjectId,
    artifactWorktreeId,
    artifactRepoId,
  ]);

  const refreshRef = useRef(refresh);
  useEffect(() => {
    refreshRef.current = refresh;
  }, [refresh]);
  useEffect(
    () =>
      useAutomationsStore.subscribe((state, previous) => {
        if (
          state.activities !== previous.activities &&
          state.hydrated &&
          previous.hydrated &&
          workflowPagePipelineLeft(previous.activities, state.activities)
        )
          void refreshRef.current();
      }),
    [],
  );

  useEffect(() => {
    setStoredPipelines((rows) =>
      contextEnabled ? [] : rows.filter((row) => row.source !== 'curated'),
    );
    void refresh();
  }, [refresh, shared.cloudAccount, contextEnabled]);

  const deletePipeline = useCallback(
    async (
      id: string,
      options: { callerShowsFailure?: () => boolean } = {},
    ): Promise<boolean> => {
      try {
        const result = await window.pipelines.delete(id);
        if (result.success) {
          await refresh();
          return true;
        }
        if (!options.callerShowsFailure?.())
          setError(result.error || 'Failed to delete workflow');
      } catch (err) {
        if (!options.callerShowsFailure?.())
          setError(getErrorMessage(err, 'Failed to delete workflow'));
      }
      return false;
    },
    [refresh],
  );

  const duplicatePipeline = useCallback(
    async (pipeline: PipelineInfo): Promise<PipelineInfo | null> => {
      try {
        const result =
          pipeline.source === 'project' && cwd && pipeline.filePath
            ? await window.pipelines.duplicate({
                id: pipeline.id,
                cwd,
                filePath: pipeline.filePath,
              })
            : pipeline.source === 'curated'
              ? await window.pipelines.duplicate({
                  source: 'curated',
                  id: pipeline.id,
                })
              : pipeline.source === 'shared' && pipeline.remoteId
                ? await window.pipelines.duplicate({
                    source: 'shared',
                    remoteId: pipeline.remoteId,
                  })
                : await window.pipelines.duplicate(pipeline.id);
        if (result.success && result.data) {
          await refresh();
          return result.data;
        }
        setError(result.error || 'Failed to duplicate workflow');
      } catch (err) {
        setError(getErrorMessage(err, 'Failed to duplicate workflow'));
      }
      return null;
    },
    [cwd, refresh],
  );

  const deleteSharedPipeline = useCallback(
    async (
      remoteId: string,
      options: { callerShowsFailure?: () => boolean } = {},
    ): Promise<boolean> => {
      try {
        const result = await window.pipelines.deleteShared({ remoteId });
        if (result.success) {
          shared.removeSharedRow(remoteId);
          return true;
        }
        if (!options.callerShowsFailure?.())
          setError(result.error || 'Failed to delete shared workflow');
      } catch (err) {
        if (!options.callerShowsFailure?.())
          setError(getErrorMessage(err, 'Failed to delete shared workflow'));
      }
      return false;
    },
    [shared],
  );

  const pipelines = useMemo(
    () => [...storedPipelines, ...projectPipelines],
    [storedPipelines, projectPipelines],
  );

  return {
    pipelines,
    loading,
    error,
    refresh,
    deletePipeline,
    duplicatePipeline,
    disabledPipelineIds,
    setPipelineEnabled,

    shared,
    deleteSharedPipeline,
    setSharedFilters: shared.setFilters,
    refreshSharedList: shared.refreshShared,
    loadMoreShared: shared.loadMoreShared,
  };
}

export type { SharedCloudListState, SharedListFilters };
