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
import { prepareCodexReportOnlyThread } from '../integration/codex-report-only';
import { getEffectiveClaudeWorkerModePreferences } from '../lib/claude-tui-workers';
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
    runClaudeWorker: (request) =>
      getClaudeWorkerSessionService().runWorker(request),
    resolveClaudeModAdmissionLaunch,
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
