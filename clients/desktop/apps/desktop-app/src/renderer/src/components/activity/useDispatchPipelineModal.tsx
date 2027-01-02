import { useCallback, useEffect, useRef, useState, type JSX } from 'react';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { CloudModelReplacementDialog } from '@canopy/ui-app';
import {
  CloudRunCheckoutDialog,
  type PipelineRunOn,
} from '@canopy/ui-app/workflows';
import type {
  CloudModelChoice,
  CloudModelPreflightResult,
} from '@canopy/protocol/canopy-core';
import { CLOUD_PIPELINE_RUN_TARGET_ID } from '@canopy/protocol/canopy-core/core/pipeline/cloud-runs';
import type {
  CloudPipelineRunCheckoutConfirmation,
  CloudPipelineRunCheckoutState,
  CloudPipelineRunStarted,
  CloudPipelineRunStartResult,
} from '@canopy/desktop-shared/types/pipeline-cloud-runs';
import {
  PIPELINE_NOW_OWNED_ERROR_CODE,
  type PipelineData,
  type PipelineExecutionStartResult,
} from '@canopy/execution-engine/types/pipeline';
import { WORKFLOW_RUN_STARTED_TOAST } from '@canopy/ui-app/workflows';
import { trackProductEvent } from '@canopy/ui-app/product-events';
import { extractIpcErrorMessage } from '@/lib/errors';
import { useGitHubStore } from '@/stores/githubStore';
import {
  DispatchPipelineModal,
  WorkflowsRunPipelineModal,
  type DispatchPipelinePluginCollectionContext,
  type PipelineRunDestination,
} from './DispatchPipelineModal';
import { usePipelineRunWatcher } from './usePipelineRunWatcher';
import { cloudRunPipelineId } from './pipelineRunOn';

export interface DispatchPipelineTarget {
  projectId: string;
  worktreeId: string;
  initialPipelineId?: string;
}

export interface WorkflowsRunOptions {
  initialPipelineId?: string;
  startOnSettings?: boolean;
  currentTarget?: { projectId: string; worktreeId: string };
}

function trackWorkflowRunStarted(
  pipeline: PipelineData,
  runOn: 'local' | 'cloud',
  scope: 'task' | 'global',
): void {
  trackProductEvent('Workflow run started', {
    run_on: runOn,
    run_scope: scope,
    pipeline_source: pipeline.info.source,
  });
}

interface DispatchPipelineModalController {
  openDispatchPipelineModal: (target: DispatchPipelineTarget) => void;
  openWorkflowsRunModal: (options?: WorkflowsRunOptions) => void;
  dispatchPipelineModal: JSX.Element | null;
}

export const PIPELINE_STARTED_TOAST = WORKFLOW_RUN_STARTED_TOAST;

export function pipelineStartedToast(
  destination: PipelineRunDestination | undefined,
): string {
  return destination?.kind === 'global' && destination.outsideNavigation
    ? `Pipeline started. Find it in ${destination.ownerLabel} › Workflows › Runs.`
    : PIPELINE_STARTED_TOAST;
}

function cloudRunStartedToast(run: CloudPipelineRunStarted): string {
  return run.admission === 'waiting'
    ? 'Pipeline queued in the cloud. It starts when one of your other cloud runs ends.'
    : 'Pipeline started in the cloud.';
}

const CLOUD_RUN_MAYBE_STARTED_TOAST =
  'The cloud run may have started. Check Workflows › Runs before you run it again.';

const CLOUD_WORKTREE_STILL_PREPARING =
  'The cloud worktree is still being set up. Run again to keep waiting.';

const CLOUD_WORKTREE_PREPARING_RETRY_MS = 10_000;
const CLOUD_WORKTREE_PREPARING_ATTEMPTS = 30;

interface CloudLaunchTarget {
  pipeline: PipelineData;
  inputs: Record<string, string>;
  destination: PipelineRunDestination;
  selectedRepoId: string | undefined;
}

interface PendingCloudModels extends CloudLaunchTarget {
  preflight: CloudModelPreflightResult;
  error: string | null;
}

interface PendingCloudCheckout extends CloudLaunchTarget {
  state: CloudPipelineRunCheckoutState;
  error: string | null;
  errorRefused: boolean;
}

function cloudRunOwner(destination: PipelineRunDestination): string {
  return destination.kind === 'global'
    ? destination.owner
    : (destination.cloudOwner ?? '');
}

function waitFor(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

interface CloudLaunch {
  request: string;
  key: string;
  confirmed?: {
    preflight: CloudModelPreflightResult;
    choices: CloudModelChoice[];
  };
  unsettled?: true;
  started?: true;
  sending?: number;
  checkout?: CloudPipelineRunCheckoutConfirmation;
}

const sharedCloudLaunch: { current: CloudLaunch | null } = { current: null };

export function useDispatchPipelineModal(): DispatchPipelineModalController {
  const [target, setTarget] = useState<DispatchPipelineTarget | null>(null);
  const [workflowsRun, setWorkflowsRun] = useState<WorkflowsRunOptions | null>(
    null,
  );
  const [dispatchRunning, setDispatchRunning] = useState(false);
  const [dispatchRunError, setDispatchRunError] = useState<string | null>(null);
  const [reloadToken, setReloadToken] = useState(0);
  const [cloudModels, setCloudModels] = useState<PendingCloudModels | null>(
    null,
  );
  const [cloudCheckout, setCloudCheckout] =
    useState<PendingCloudCheckout | null>(null);
  const cloudLaunchGeneration = useRef(0);
  const cloudPreparing = useRef(false);
  const [cloudPreparingShown, setCloudPreparingShown] = useState(false);
  const cloudLaunch = sharedCloudLaunch;
  const watcher = usePipelineRunWatcher(
    target ?? workflowsRun?.currentTarget ?? null,
  );

  const ownLaunch = useRef<CloudLaunch | null>(null);
  useEffect(() => {
    const generation = cloudLaunchGeneration;
    const preparing = cloudPreparing;
    const own = ownLaunch;
    return (): void => {
      generation.current += 1;
      preparing.current = false;
      const launch = own.current;
      if (
        launch !== null &&
        sharedCloudLaunch.current === launch &&
        launch.unsettled !== true &&
        (launch.sending ?? 0) === 0
      )
        sharedCloudLaunch.current = null;
    };
  }, []);

  const closeDispatchModal = useCallback((): void => {
    if (dispatchRunning && !cloudPreparing.current) return;
    setTarget(null);
    setWorkflowsRun(null);
    setCloudModels(null);
    setCloudCheckout(null);
    setDispatchRunError(null);
    cloudLaunchGeneration.current += 1;
    if (
      cloudLaunch.current?.unsettled !== true &&
      (cloudLaunch.current?.sending ?? 0) === 0
    )
      cloudLaunch.current = null;
    cloudPreparing.current = false;
    setCloudPreparingShown(false);
    setDispatchRunning(false);
    watcher.reset();
  }, [dispatchRunning, watcher]);

  const openDispatchPipelineModal = useCallback(
    (nextTarget: DispatchPipelineTarget): void => {
      setWorkflowsRun(null);
      setTarget(nextTarget);
      setDispatchRunError(null);
    },
    [],
  );

  const openWorkflowsRunModal = useCallback(
    (options: WorkflowsRunOptions = {}): void => {
      setTarget(null);
      setWorkflowsRun(options);
      setDispatchRunError(null);
    },
    [],
  );

  const clearDispatchError = useCallback((): void => {
    setDispatchRunError(null);
  }, []);

  const startCloudRun = useCallback(
    async (
      launchTarget: CloudLaunchTarget,
      confirmed?: {
        models?: {
          preflight: CloudModelPreflightResult;
          choices: CloudModelChoice[];
        };
        checkout?: CloudPipelineRunCheckoutConfirmation;
      },
    ): Promise<void> => {
      const { pipeline, inputs, destination, selectedRepoId } = launchTarget;
      if (cloudPreparing.current) return;
      setDispatchRunning(true);
      setDispatchRunError(null);
      if (confirmed?.checkout !== undefined)
        setCloudCheckout((current) =>
          current ? { ...current, error: null, errorRefused: false } : current,
        );
      let confirmationsClosed = false;
      const fail = (message: string, refused = false): void => {
        if (confirmationsClosed) setDispatchRunError(message);
        else if (confirmed?.models)
          setCloudModels((current) =>
            current ? { ...current, error: message } : current,
          );
        else if (confirmed?.checkout !== undefined)
          setCloudCheckout((current) =>
            current
              ? { ...current, error: message, errorRefused: refused }
              : current,
          );
        else setDispatchRunError(message);
      };
      const pipelineId = cloudRunPipelineId(pipeline) ?? pipeline.info.id;
      const owner = cloudRunOwner(destination);
      const task =
        destination.kind === 'current-task'
          ? {
              projectId: destination.projectId,
              worktreeId: destination.worktreeId,
              ...(selectedRepoId === undefined
                ? {}
                : { cloudRepoId: selectedRepoId }),
            }
          : null;
      const request = JSON.stringify([pipelineId, inputs, owner, task]);
      if (
        cloudLaunch.current?.request !== request ||
        cloudLaunch.current.started === true
      )
        cloudLaunch.current = { request, key: crypto.randomUUID() };
      ownLaunch.current = cloudLaunch.current;
      if (confirmed?.models && cloudLaunch.current.unsettled !== true)
        cloudLaunch.current.confirmed = confirmed.models;
      if (confirmed?.checkout !== undefined)
        cloudLaunch.current.checkout = confirmed.checkout;
      const launch = cloudLaunch.current;
      const checkout = launch.checkout;
      const sent = launch.confirmed;
      const generation = cloudLaunchGeneration.current;
      const keepAfterClose = (): void => {
        if (launch.started === true) return;
        launch.unsettled = true;
        if (cloudLaunch.current === null) cloudLaunch.current = launch;
        useGitHubStore
          .getState()
          .addToast(CLOUD_RUN_MAYBE_STARTED_TOAST, 'warning', undefined, {
            category: 'Pipeline',
            persistent: true,
            forceInApp: true,
          });
      };
      try {
        const sendOnce = (): Promise<CloudPipelineRunStartResult> =>
          window.pipelines.execute(pipeline.content, {
            pipelineId,
            ...(task === null
              ? { scope: 'global', target: { scope: 'global' } }
              : { scope: 'worktree', ...task }),
            eventName: 'dispatch',
            inputs,
            requestedOwner: owner,
            targetId: CLOUD_PIPELINE_RUN_TARGET_ID,
            cloudIdempotencyKey: launch.key,
            ...(checkout === undefined
              ? {}
              : { cloudCheckoutConfirmed: checkout }),
            ...(pipeline.info.source === 'shared' &&
            pipeline.info.serverId &&
            pipeline.info.remoteId
              ? {
                  sharedPipeline: {
                    serverId: pipeline.info.serverId,
                    remoteId: pipeline.info.remoteId,
                  },
                }
              : {}),
            ...(sent
              ? {
                  cloudModelChoices: {
                    definitionHash: sent.preflight.definitionHash,
                    policyFingerprint: sent.preflight.policyFingerprint,
                    choices: sent.choices,
                  },
                }
              : {}),
          });
        const send = async (): Promise<CloudPipelineRunStartResult> => {
          launch.sending = (launch.sending ?? 0) + 1;
          try {
            return await sendOnce();
          } finally {
            launch.sending = (launch.sending ?? 1) - 1;
          }
        };
        const answeredAfterClose = (
          answer: CloudPipelineRunStartResult,
        ): void => {
          if (answer.success) {
            if (launch.started !== true)
              trackWorkflowRunStarted(
                pipeline,
                'cloud',
                task === null ? 'global' : 'task',
              );
            launch.started = true;
          }
          if (
            cloudLaunch.current === launch &&
            (launch.sending ?? 0) === 0 &&
            (answer.success ||
              (answer.errorCode !== 'cloud_start_uncertain' &&
                launch.unsettled !== true))
          )
            cloudLaunch.current = null;
          if (answer.success)
            useGitHubStore
              .getState()
              .addToast(
                cloudRunStartedToast(answer.cloudRun),
                'success',
                undefined,
                { category: 'Pipeline' },
              );
          else if (answer.errorCode === 'cloud_start_uncertain')
            keepAfterClose();
        };
        let result = await send();
        if (cloudLaunchGeneration.current !== generation) {
          answeredAfterClose(result);
          return;
        }
        for (
          let attempt = 1;
          !result.success &&
          result.errorCode === 'cloud_worktree_preparing' &&
          attempt < CLOUD_WORKTREE_PREPARING_ATTEMPTS;
          attempt++
        ) {
          cloudPreparing.current = true;
          setCloudPreparingShown(true);
          confirmationsClosed = true;
          setCloudCheckout(null);
          setCloudModels(null);
          setDispatchRunError(result.error);
          await waitFor(CLOUD_WORKTREE_PREPARING_RETRY_MS);
          if (cloudLaunchGeneration.current !== generation) return;
          result = await send();
          if (cloudLaunchGeneration.current !== generation) {
            answeredAfterClose(result);
            return;
          }
        }
        if (
          !result.success &&
          result.errorCode === 'cloud_worktree_preparing'
        ) {
          fail(CLOUD_WORKTREE_STILL_PREPARING);
          return;
        }
        if (result.success) {
          if (launch.started !== true)
            trackWorkflowRunStarted(
              pipeline,
              'cloud',
              task === null ? 'global' : 'task',
            );
          launch.started = true;
        }
        if (
          result.success ||
          (result.errorCode !== 'cloud_start_uncertain' &&
            result.errorCode !== 'cloud_unavailable' &&
            result.errorCode !== 'cloud_models_unconfirmed' &&
            result.errorCode !== 'cloud_checkout_unconfirmed' &&
            result.errorCode !== 'cloud_worktree_preparing' &&
            launch.unsettled !== true)
        ) {
          if (cloudLaunch.current === launch) cloudLaunch.current = null;
        } else if (
          result.errorCode === 'cloud_start_uncertain' &&
          launch.started !== true
        ) {
          launch.unsettled = true;
          if (cloudLaunch.current === null) cloudLaunch.current = launch;
          setCloudModels(null);
          setCloudCheckout(null);
          setDispatchRunError(result.error);
          return;
        }
        if (result.success) {
          watcher.reset();
          setCloudModels(null);
          setCloudCheckout(null);
          setDispatchRunError(null);
          setWorkflowsRun(null);
          useGitHubStore
            .getState()
            .addToast(
              cloudRunStartedToast(result.cloudRun),
              'success',
              undefined,
              {
                category: 'Pipeline',
              },
            );
          return;
        }
        if (result.errorCode === 'cloud_checkout_unconfirmed') {
          delete launch.confirmed;
          delete launch.checkout;
          cloudLaunch.current = launch;
          setCloudModels(null);
          setCloudCheckout({
            ...launchTarget,
            state: result.checkout,
            error: null,
            errorRefused: false,
          });
          return;
        }
        if (result.errorCode === 'cloud_models_unconfirmed') {
          delete launch.unsettled;
          delete launch.confirmed;
          cloudLaunch.current = launch;
          setCloudCheckout(null);
          setCloudModels({
            ...launchTarget,
            preflight: result.cloudModels,
            error: confirmed?.models ? result.error : null,
          });
          return;
        }
        fail(result.error, result.errorCode === 'cloud_unavailable');
      } catch (error: unknown) {
        reportClientAppError(error);
        if (cloudLaunchGeneration.current !== generation) {
          keepAfterClose();
          return;
        }
        if (launch.started !== true) {
          launch.unsettled = true;
          if (cloudLaunch.current === null) cloudLaunch.current = launch;
        }
        setCloudModels(null);
        setCloudCheckout(null);
        setDispatchRunError(extractIpcErrorMessage(error));
      } finally {
        if (cloudLaunchGeneration.current === generation) {
          cloudPreparing.current = false;
          setCloudPreparingShown(false);
          setDispatchRunning(false);
        }
      }
    },
    [watcher],
  );

  const handleDispatchRun = useCallback(
    async (
      pipeline: PipelineData,
      inputs: Record<string, string>,
      selectedRepoId: string | undefined,
      pluginCollectionContext: DispatchPipelinePluginCollectionContext,
      destination?: PipelineRunDestination,
    ): Promise<void> => {
      if (destination?.kind === 'global') {
        setDispatchRunError(null);
        await startGlobalRun(pipeline, inputs, pluginCollectionContext, {
          requestedOwner: destination.requestedOwner,
          onStarted: () => {
            trackWorkflowRunStarted(pipeline, 'local', 'global');
            watcher.reset();
            setWorkflowsRun(null);
            useGitHubStore
              .getState()
              .addToast(
                pipelineStartedToast(destination),
                'success',
                undefined,
                {
                  category: 'Pipeline',
                },
              );
          },
          setRunning: setDispatchRunning,
          setError: (message, errorCode) => {
            setDispatchRunError(message);
            if (errorCode === PIPELINE_NOW_OWNED_ERROR_CODE)
              setReloadToken((current) => current + 1);
          },
        });
        return;
      }
      const taskTarget =
        destination?.kind === 'current-task' ? destination : target;
      if (!taskTarget) {
        setDispatchRunError('No worktree is selected');
        return;
      }

      setDispatchRunning(true);
      setDispatchRunError(null);

      let cwd: string;
      try {
        cwd = await window.api.getWorktreePath({
          projectId: taskTarget.projectId,
          worktreeId: taskTarget.worktreeId,
          repoId: selectedRepoId,
        });
      } catch (error: unknown) {
        setDispatchRunning(false);
        setDispatchRunError(
          error instanceof Error
            ? error.message
            : 'Failed to resolve worktree path',
        );
        return;
      }

      try {
        const appAdvisorPipelineWatchers = watcher.appAdvisorPipelineWatchers();
        const result = await window.pipelines.execute(pipeline.content, {
          cwd,
          pipelineId: pipeline.info.id,
          pipelineFilePath:
            pipeline.info.source === 'project'
              ? pipeline.info.filePath
              : undefined,
          repoPath: pipeline.info.source === 'project' ? cwd : undefined,
          projectId: taskTarget.projectId,
          worktreeId: taskTarget.worktreeId,
          eventName: 'dispatch',
          inputs,
          pluginCollectionPreferences: pluginCollectionContext.preferences,
          ...(pluginCollectionContext.modelAliasPreferences
            ? {
                modelAliasPreferences:
                  pluginCollectionContext.modelAliasPreferences,
              }
            : {}),
          modelConfig: pluginCollectionContext.modelConfig,
          ...(appAdvisorPipelineWatchers ? { appAdvisorPipelineWatchers } : {}),
          ...(pluginCollectionContext.pipelinePreferenceLocator
            ? {
                pipelinePreferenceLocator:
                  pluginCollectionContext.pipelinePreferenceLocator,
              }
            : {}),
          ...(pipeline.info.source === 'shared' &&
          pipeline.info.serverId &&
          pipeline.info.remoteId
            ? {
                sharedPipeline: {
                  serverId: pipeline.info.serverId,
                  remoteId: pipeline.info.remoteId,
                },
              }
            : {}),
        });

        if (!result.success) {
          setDispatchRunError(result.error ?? 'Workflow execution failed');
          return;
        }

        trackWorkflowRunStarted(pipeline, 'local', 'task');
        watcher.reset();
        if (destination !== undefined) {
          useGitHubStore
            .getState()
            .addToast(pipelineStartedToast(destination), 'success', undefined, {
              category: 'Pipeline',
            });
        }
        setTarget(null);
        setWorkflowsRun(null);
        setDispatchRunError(null);
      } catch (error: unknown) {
        setDispatchRunError(extractIpcErrorMessage(error));
      } finally {
        setDispatchRunning(false);
      }
    },
    [target, watcher],
  );

  const handleWorkflowsRun = useCallback(
    async (
      pipeline: PipelineData,
      inputs: Record<string, string>,
      selectedRepoId: string | undefined,
      pluginCollectionContext: DispatchPipelinePluginCollectionContext,
      destination: PipelineRunDestination,
      runOn: PipelineRunOn,
    ): Promise<void> => {
      if (cloudPreparing.current) return;
      if (runOn === 'local') {
        await handleDispatchRun(
          pipeline,
          inputs,
          selectedRepoId,
          pluginCollectionContext,
          destination,
        );
        return;
      }
      await startCloudRun({ pipeline, inputs, destination, selectedRepoId });
    },
    [handleDispatchRun, startCloudRun],
  );

  const cloudModelsDialog = cloudModels ? (
    <CloudModelReplacementDialog
      key={
        cloudModels.preflight.definitionHash +
        cloudModels.preflight.policyFingerprint
      }
      preflight={cloudModels.preflight}
      busy={dispatchRunning}
      error={cloudModels.error}
      onCancel={() => {
        if (
          cloudLaunch.current?.unsettled !== true &&
          (cloudLaunch.current?.sending ?? 0) === 0
        )
          cloudLaunch.current = null;
        setCloudModels(null);
      }}
      onConfirm={(choices) =>
        void startCloudRun(cloudModels, {
          models: { preflight: cloudModels.preflight, choices },
        })
      }
    />
  ) : null;

  const cloudCheckoutDialog = cloudCheckout ? (
    <CloudRunCheckoutDialog
      key={cloudCheckout.state.headSha}
      state={cloudCheckout.state}
      busy={dispatchRunning}
      errorMessage={cloudCheckout.error}
      {...(cloudCheckout.errorRefused
        ? { errorRecordingDisabled: true as const }
        : { errorSource: 'cloud-run-checkout' })}
      onCancel={() => {
        if (
          cloudLaunch.current?.unsettled !== true &&
          (cloudLaunch.current?.sending ?? 0) === 0
        )
          cloudLaunch.current = null;
        setCloudCheckout(null);
      }}
      onConfirm={() =>
        void startCloudRun(cloudCheckout, {
          checkout: {
            repository: cloudCheckout.state.repository,
            branch: cloudCheckout.state.branch,
            headSha: cloudCheckout.state.headSha,
          },
        })
      }
    />
  ) : null;

  const runDialog = workflowsRun ? (
    <WorkflowsRunPipelineModal
      currentTarget={workflowsRun.currentTarget}
      initialPipelineId={workflowsRun.initialPipelineId}
      startOnSettings={workflowsRun.startOnSettings}
      onClose={closeDispatchModal}
      onRun={handleWorkflowsRun}
      isRunning={dispatchRunning && !cloudPreparingShown}
      waiting={cloudPreparingShown}
      runError={dispatchRunError}
      onClearError={clearDispatchError}
      reloadToken={reloadToken}
      watcherRecipientGroups={watcher.recipientGroups}
      onWatcherSelectionChange={watcher.onWatcherSelectionChange}
    />
  ) : target ? (
    <DispatchPipelineModal
      projectId={target.projectId}
      worktreeId={target.worktreeId}
      initialPipelineId={target.initialPipelineId}
      onClose={closeDispatchModal}
      onRun={handleDispatchRun}
      isRunning={dispatchRunning}
      runError={dispatchRunError}
      onClearError={clearDispatchError}
      watcherRecipientGroups={watcher.recipientGroups}
      onWatcherSelectionChange={watcher.onWatcherSelectionChange}
    />
  ) : null;

  const dispatchPipelineModal =
    runDialog === null ? null : (
      <>
        {runDialog}
        {cloudModelsDialog}
        {cloudCheckoutDialog}
      </>
    );

  return {
    openDispatchPipelineModal,
    openWorkflowsRunModal,
    dispatchPipelineModal,
  };
}

type StartErrorCode = Extract<
  PipelineExecutionStartResult,
  { success: false }
>['errorCode'];

async function startGlobalRun(
  pipeline: PipelineData,
  inputs: Record<string, string>,
  pluginCollectionContext: DispatchPipelinePluginCollectionContext,
  handlers: {
    requestedOwner: string | undefined;
    onStarted: () => void;
    setRunning: (running: boolean) => void;
    setError: (message: string, errorCode?: StartErrorCode) => void;
  },
): Promise<void> {
  handlers.setRunning(true);
  try {
    const result = await window.pipelines.execute(pipeline.content, {
      pipelineId: pipeline.info.id,
      scope: 'global',
      target: { scope: 'global' },
      eventName: 'dispatch',
      inputs,
      ...(handlers.requestedOwner !== undefined
        ? { requestedOwner: handlers.requestedOwner }
        : {}),
      pluginCollectionPreferences: pluginCollectionContext.preferences,
      ...(pluginCollectionContext.modelAliasPreferences
        ? {
            modelAliasPreferences:
              pluginCollectionContext.modelAliasPreferences,
          }
        : {}),
      modelConfig: pluginCollectionContext.modelConfig,
      ...(pluginCollectionContext.pipelinePreferenceLocator
        ? {
            pipelinePreferenceLocator:
              pluginCollectionContext.pipelinePreferenceLocator,
          }
        : {}),
      ...(pipeline.info.source === 'shared' &&
      pipeline.info.serverId &&
      pipeline.info.remoteId
        ? {
            sharedPipeline: {
              serverId: pipeline.info.serverId,
              remoteId: pipeline.info.remoteId,
            },
          }
        : {}),
    });
    if (!result.success) {
      handlers.setError(
        result.error ?? 'Pipeline execution failed',
        result.errorCode,
      );
      return;
    }
    handlers.onStarted();
  } catch (error: unknown) {
    handlers.setError(extractIpcErrorMessage(error));
  } finally {
    handlers.setRunning(false);
  }
}
