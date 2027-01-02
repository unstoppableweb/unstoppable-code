import { claudeQuery } from '@canopy/execution-engine/node/claude/claude-query';
import type { SessionHostHelperExecutionPort } from '@canopy/core-runtime/node/agent/session';
import { resolveClaudeModAdmissionLaunch } from '@canopy/desktop-shared/node/claude/claude-mod-admission-launch';
import { spawnClaudeCodeProcessOffMain } from '../agents/claude-process-host-runner';
import { claudeRuntime } from '@canopy/core-runtime/node/agent/providers/claude';
import { codexRuntimeForWorkerRun } from '../codex/runtime-service';
import {
  admitCodexSpeed,
  reportCodexSpeedTurnFailure,
} from '@canopy/core-runtime/node/agent/providers/codex';
import { runDaemonClaudeWorker } from '../canopy-runtime/daemon-workers-ipc-bridge';
import { helperProfileEnvironment } from './helper-claude-profile';
import { prepareCodexReportOnlyThread } from '../integration/codex-report-only';
import { isEligibleForDaemonClaudeWorkerRunner } from '../lib/claude-tui-workers';
import { readPreferencesFile } from '../lib/preferences-store';
import { admitDisplacedClaudeHelperLaunch } from '../integration/displaced-claude-launch-gate';
import { markObservedHelperTaskAiCreditsRouted } from '../lib/helper-observed-task';
import { resolveCodexRuntimeEnvironmentProfile } from '../lib/user-environment-runtime';
import {
  resolveHelperInvocation,
  resolveHelperWorkOwner,
} from '../ollama/helper-invocation';
import { runHelperThroughWorker } from './helper-runs';

export function createDesktopSessionHelperExecutionPort(): SessionHostHelperExecutionPort {
  const port: SessionHostHelperExecutionPort = {
    runHelperThroughWorker,
    claudeQuery: (input): AsyncIterable<unknown> => {
      const options = input.options;
      if (!options) return claudeQuery({ prompt: input.prompt });
      const { useOffMainSpawn, ...sdkOptions } = options;
      return claudeQuery({
        prompt: input.prompt,
        options: {
          ...sdkOptions,
          ...(useOffMainSpawn
            ? { spawnClaudeCodeProcess: spawnClaudeCodeProcessOffMain }
            : {}),
        },
      });
    },
    runClaudeWorker: async (request) => {
      if (
        !isEligibleForDaemonClaudeWorkerRunner({
          ...request,
          ...helperProfileEnvironment(request.projectId, undefined),
        })
      )
        throw new Error('Claude terminal worker mode is disabled.');
      return runDaemonClaudeWorker(request);
    },
    canRunClaudeTextWorkerOnDaemon: (input) =>
      isEligibleForDaemonClaudeWorkerRunner({
        settingSources: [],
        permission: { tools: [] },
        ...(input.projectId !== undefined && { projectId: input.projectId }),
        ...(input.claudeEnvOverride !== undefined && {
          claudeEnvOverride: input.claudeEnvOverride,
        }),
        ...helperProfileEnvironment(input.projectId, undefined),
      }),
    resolveClaudeModAdmissionLaunch,
    admitDisplacedClaudeTextLaunch: async (request) => {
      const preferences = await readPreferencesFile().catch(() => null);
      if (preferences?.canopyBackgroundProcessesMode !== 'terminal')
        return undefined;
      const launch = await admitDisplacedClaudeHelperLaunch({
        site: 'text_helper',
        ...(request.workspaceId !== undefined
          ? { projectId: request.workspaceId }
          : {}),
        cwd: request.cwd,
        fullAccess: true,
        settingSources: [],
        ...(request.trustedEnvOverride
          ? { trustedEnvOverride: request.trustedEnvOverride }
          : {}),
        ...(request.sessionId ? { sessionId: request.sessionId } : {}),
      });
      return {
        env: launch.env,
        ...(launch.claudeModAdmission
          ? { claudeModAdmission: launch.claudeModAdmission }
          : {}),
        dispose: launch.dispose,
      };
    },
    markObservedHelperTaskAiCreditsRouted,
    getContextUsageForClaudeSession: (...args) =>
      claudeRuntime().getContextUsageForClaudeSession(...args),
    stopTaskForClaudeSession: (...args) =>
      claudeRuntime().stopTaskForClaudeSession(...args),
    resolveCodexRuntimeEnvironmentProfile,
    resolveHelperInvocation,
    resolveHelperWorkOwner,
    codexRuntimeForWorkerRun,
    admitCodexSpeed: async (speed, evidence) => {
      const admission = await admitCodexSpeed(speed, evidence);
      return {
        speed: admission.speed,
        reportTurnFailure: (runtimeModel, failure) =>
          reportCodexSpeedTurnFailure(admission, runtimeModel, failure),
      };
    },
    prepareCodexReportOnlyThread,
  };
  return Object.freeze(port);
}
