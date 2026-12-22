/*
 * Electron main's worker-plane helper execution adapter for `AgentSessionHostPort`
 * (CAN-9909, Lane 3 PR 3).
 *
 * Lives under `main/helper-runs/` (inside `MAIN_WORKER_PLANE`) so provider SDK
 * and worker-runtime launches stay inside the worker plane rather than crossing
 * into `main/agent-host-adapters/`.
 */
import { query as claudeQuery } from '@anthropic-ai/claude-agent-sdk';
import type { SessionHostHelperExecutionPort } from '@canopy/core-runtime/node/agent/session';
import { resolveClaudeModAdmissionLaunch } from '@canopy/desktop-shared/node/claude/claude-mod-admission-launch';
import { spawnClaudeCodeProcessOffMain } from '../agents/claude-process-host-runner';
import { claudeRuntime } from '@canopy/core-runtime/node/agent/providers/claude';
import { codexRuntimeForWorkerRun } from '../codex/runtime-service';
import {
  admitCodexSpeed,
  reportCodexSpeedTurnFailure,
} from '@canopy/core-runtime/node/agent/providers/codex';
import { getClaudeWorkerSessionService } from '../integration/claude-worker-session-service';
import { runDaemonClaudeWorker } from '../canopy-runtime/daemon-workers-ipc-bridge';
import { helperProfileEnvironment } from './helper-claude-profile';
import { prepareCodexReportOnlyThread } from '../integration/codex-report-only';
import {
  getEffectiveClaudeWorkerModePreferences,
  isClaudeWorkerHostUnavailable,
  isEligibleForDaemonClaudeWorkerRunner,
} from '../lib/claude-tui-workers';
import { readPreferencesFile } from '../lib/preferences-store';
import { admitDisplacedClaudeHelperLaunch } from '../integration/displaced-claude-launch-gate';
import { markObservedHelperTaskAiCreditsRouted } from '../lib/helper-observed-task';
import { resolveCodexRuntimeEnvironmentProfile } from '../lib/user-environment-runtime';
import {
  resolveHelperInvocation,
  resolveHelperWorkOwner,
} from '../ollama/helper-invocation';
import { runHelperThroughWorker } from './helper-runs';

/** Worker-plane implementation of `AgentSessionHostPort['helperExecution']`. */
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
    runClaudeWorker: (request) => {
      // Profile parity: the legacy worker resolves the workspace profile with
      // its default worktree, so eligibility inspects that same environment.
      if (
        isEligibleForDaemonClaudeWorkerRunner({
          ...request,
          ...helperProfileEnvironment(request.projectId, undefined),
        })
      ) {
        return runDaemonClaudeWorker(request);
      }
      return getClaudeWorkerSessionService().runWorker(request);
    },
    canRunClaudeTextWorkerOnDaemon: (input) =>
      isEligibleForDaemonClaudeWorkerRunner({
        // Text helpers: no tools, settings, MCP servers, plugins, or resume.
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
      // Displaced exactly when structured helpers are: a saved terminal mode
      // the ownership gate turned off. A flag outage keeps the SDK policy.
      const preferences = await readPreferencesFile().catch(() => null);
      if (
        preferences?.canopyBackgroundProcessesMode !== 'terminal' ||
        !isClaudeWorkerHostUnavailable()
      )
        return undefined;
      // The worker ran text helpers with no tools, settings or MCP servers,
      // under full access in the workspace's managed terminal.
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
    getEffectiveClaudeWorkerModePreferences,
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
