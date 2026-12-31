import { LaunchIcon } from '@canopy/ui-shared/icons';
import { useCallback, useMemo, type JSX } from 'react';
import { useStoreWithEqualityFn } from 'zustand/traditional';
import type { ScriptRunResponse } from '@canopy/desktop-shared/types';
import {
  ActivityActionRow,
  ExecutionActionButton,
  HeaderActionButton,
  Tooltip,
} from '@canopy/ui-shared/components';
import { RocketLaunchIcon, StopIcon } from '@canopy/ui-shared/icons/AppIcons';
import { LoadingSpinner } from '@/components/shared/loading/spinners/LoadingSpinner';
import { useProjectsStore } from '@/stores/projectsStore';
import {
  hasActiveWorkspaceLaunchRun,
  isScriptRunActive,
  isWorkspaceLaunchRun,
  useScriptsStore,
  type ScriptRunState,
} from '@/stores/scriptsStore';
import { sameRunsApartFromOutput } from '@/lib/run-output-equality';
import {
  ActivityOpenControl,
  type ActivityOpenSection,
} from './ActivityOpenControl';
import {
  buildScriptEntries,
  findWorkspaceLaunchEntry,
  hasRunScripts,
} from './script-utils';
import { useWorktreeEffective } from '@/hooks/useWorktreeEffective';
import { useGitHubStore } from '@/stores/githubStore';
import {
  guardWorktreeLaunch,
  readFreshLaunchProject,
} from '@/components/worktree/worktree-launch';

export interface WorktreeLaunchButtonProps {
  projectId: string;
  worktreeId: string;
  onLaunch?: () => void;
  launchLabel?: string;
  card?: boolean;
  launchTestId?: string;
}

export function WorktreeLaunchButton({
  projectId,
  worktreeId,
  onLaunch,
  launchLabel = 'Launch',
  card = false,
  launchTestId = 'worktree-top-launch',
}: WorktreeLaunchButtonProps): JSX.Element {
  useWorktreeEffective(projectId, worktreeId);
  const worktreeKey = `${projectId}/${worktreeId}`;
  const projects = useProjectsStore((state) => state.projects);
  const selectedProject = projects.find((p) => p.id === projectId) ?? null;
  const isMultiRepoWorkspace = selectedProject?.type === 'multi-repo';
  const appliedProjectWorktreeScripts = useProjectsStore(
    (state) => state.appliedProjectWorktreeScripts,
  );
  const showRunButton =
    onLaunch !== undefined ||
    hasRunScripts(
      projects,
      projectId,
      worktreeId,
      appliedProjectWorktreeScripts,
    );

  const startRun = useScriptsStore((state) => state.startRun);
  const completeRun = useScriptsStore((state) => state.completeRun);
  const isRunning = useScriptsStore((state): boolean => {
    const worktreeRuns = state.runs[worktreeKey];
    if (!worktreeRuns) return false;
    if (isMultiRepoWorkspace) {
      return Object.values(worktreeRuns).some(
        (run) => isWorkspaceLaunchRun(run) && run.status === 'running',
      );
    }
    return Object.values(worktreeRuns).some(
      (run) => run.lifecycle === 'launch' && run.status === 'running',
    );
  });
  const isStopping = useScriptsStore((state): boolean => {
    const worktreeRuns = state.runs[worktreeKey];
    if (!worktreeRuns) return false;
    if (isMultiRepoWorkspace) {
      return Object.values(worktreeRuns).some(
        (run) => isWorkspaceLaunchRun(run) && run.status === 'stopping',
      );
    }
    return Object.values(worktreeRuns).some(
      (run) => run.lifecycle === 'launch' && run.status === 'stopping',
    );
  });
  const isSetupRunning = useScriptsStore((state): boolean => {
    const worktreeRuns = state.runs[worktreeKey];
    if (!worktreeRuns) return false;
    return Object.values(worktreeRuns).some(
      (run) =>
        isScriptRunActive(run.status) &&
        (run.lifecycle === 'before-setup' ||
          run.lifecycle === 'setup' ||
          run.lifecycle === 'after-setup'),
    );
  });
  const worktreeRuns = useStoreWithEqualityFn(
    useScriptsStore,
    (state): Record<string, ScriptRunState> | undefined =>
      state.runs[worktreeKey],
    sameRunsApartFromOutput,
  );

  const openSections = useMemo((): ActivityOpenSection[] => {
    if (!worktreeRuns) return [];
    const sections: ActivityOpenSection[] = [];
    for (const [scriptKey, run] of Object.entries(worktreeRuns)) {
      if (run.status !== 'running') continue;
      if (run.devServerHits.length === 0) continue;
      const section: ActivityOpenSection = {
        scriptKey,
        scriptLabel: run.label,
        hits: run.devServerHits,
      };
      if (isMultiRepoWorkspace) {
        if (run.target === 'workspace-root') {
          section.repoContext = 'Project root';
        } else if (run.target === 'workspace-repo' && run.repoName) {
          section.repoContext = run.repoName;
        }
      }
      sections.push(section);
    }
    return sections;
  }, [worktreeRuns, isMultiRepoWorkspace]);

  const devServerContext = useMemo(
    () => ({ projectId, worktreeId }),
    [projectId, worktreeId],
  );

  const runLaunch = useCallback(async (): Promise<void> => {
    if (!selectedProject) return;
    const freshProject = await readFreshLaunchProject(projectId, worktreeId);
    if (!freshProject) return;
    const entries = buildScriptEntries(
      freshProject,
      worktreeId,
      appliedProjectWorktreeScripts,
    );

    if (freshProject.type === 'multi-repo') {
      const currentRuns = useScriptsStore.getState().runs[worktreeKey];
      if (hasActiveWorkspaceLaunchRun(currentRuns)) {
        return;
      }
      const workspaceLaunch = findWorkspaceLaunchEntry(entries);
      if (!workspaceLaunch?.onRun) {
        useGitHubStore
          .getState()
          .addToast('This worktree has no launch command', 'warning');
        return;
      }
      void workspaceLaunch.onRun().catch(() => undefined);
      return;
    }

    const runEntries = entries.filter(
      (entry) => entry.script.lifecycle === 'launch',
    );
    if (!runEntries.some((entry) => entry.request)) {
      useGitHubStore
        .getState()
        .addToast('This worktree has no launch command', 'warning');
      return;
    }
    for (const entry of runEntries) {
      if (!entry.request) {
        continue;
      }

      startRun(projectId, worktreeId, entry.script);
      void window.api
        .runScript(entry.request)
        .then((response: ScriptRunResponse) => {
          completeRun(projectId, worktreeId, entry.script.scriptKey, response);
        })
        .catch((cause: unknown) => {
          completeRun(projectId, worktreeId, entry.script.scriptKey, {
            success: false,
            exitCode: null,
            output:
              cause instanceof Error
                ? cause.message
                : 'Script execution failed',
            timedOut: false,
            durationMs: 0,
          });
        });
    }
  }, [
    appliedProjectWorktreeScripts,
    completeRun,
    projectId,
    selectedProject,
    startRun,
    worktreeId,
    worktreeKey,
  ]);

  const handleRun = useCallback((): void => {
    if (onLaunch !== undefined) {
      onLaunch();
      return;
    }
    void guardWorktreeLaunch(projectId, worktreeId, runLaunch);
  }, [onLaunch, projectId, runLaunch, worktreeId]);

  const handleStop = useCallback((): void => {
    const scriptsState = useScriptsStore.getState();
    const currentRuns = scriptsState.runs[worktreeKey];
    if (!currentRuns) return;
    for (const [scriptKey, run] of Object.entries(currentRuns)) {
      const isLaunchRun = isMultiRepoWorkspace
        ? isWorkspaceLaunchRun(run)
        : run.lifecycle === 'launch';
      if (run.status === 'running' && isLaunchRun) {
        if (!scriptsState.markStopping(projectId, worktreeId, scriptKey)) {
          continue;
        }
        void window.api
          .stopScript({ projectId, worktreeId, scriptKey })
          .then((response) => {
            const latestScriptsState = useScriptsStore.getState();
            if (response) {
              latestScriptsState.completeRun(
                projectId,
                worktreeId,
                scriptKey,
                response,
              );
              return;
            }
            latestScriptsState.completeStaleRun(
              projectId,
              worktreeId,
              scriptKey,
            );
          })
          .catch(() => {
            useScriptsStore
              .getState()
              .completeStaleRun(projectId, worktreeId, scriptKey);
          });
      }
    }
  }, [isMultiRepoWorkspace, projectId, worktreeId, worktreeKey]);

  if (!showRunButton && openSections.length === 0) {
    return <></>;
  }

  if (card) {
    const stop = isRunning || isStopping;
    return (
      <>
        {showRunButton && (
          <ActivityActionRow
            icon={stop ? <StopIcon /> : <LaunchIcon />}
            label={isStopping ? 'Stopping' : stop ? 'Stop' : launchLabel}
            title={stop ? 'Stop scripts' : 'Launch scripts'}
            testId={launchTestId}
            disabled={isStopping || (!stop && isSetupRunning)}
            onClick={stop ? handleStop : handleRun}
          />
        )}
        <ActivityOpenControl
          sections={openSections}
          context={devServerContext}
          variant="header"
        />
      </>
    );
  }
  return (
    <div
      className="hidden items-center gap-1.5 @[200px]/topbar:flex"
      data-testid="worktree-launch-button"
    >
      {showRunButton &&
        (onLaunch === undefined && (isRunning || isStopping) ? (
          <Tooltip label={isStopping ? 'Stopping scripts' : 'Stop scripts'}>
            <HeaderActionButton
              tone="destructive"
              onClick={handleStop}
              disabled={isStopping}
              aria-label={isStopping ? 'Stopping scripts' : 'Stop scripts'}
            >
              <span className="inline-flex items-center gap-2.5">
                <LoadingSpinner />
                {isStopping ? 'Stopping' : 'Stop'}
              </span>
            </HeaderActionButton>
          </Tooltip>
        ) : (
          <Tooltip
            label={onLaunch === undefined ? 'Launch scripts' : launchLabel}
          >
            <ExecutionActionButton
              label={launchLabel}
              ariaLabel={
                onLaunch === undefined ? 'Launch scripts' : launchLabel
              }
              variant="primary"
              dataTestId={launchTestId}
              disabled={isSetupRunning}
              onClick={handleRun}
              iconOnlyWhenNarrow
              icon={<RocketLaunchIcon size="sm" aria-hidden="true" />}
            />
          </Tooltip>
        ))}
      <ActivityOpenControl
        sections={openSections}
        context={devServerContext}
        variant="header"
      />
    </div>
  );
}
