// The Claude worker session core lives in desktop-shared (CAN-9909 U0).
// Electron main binds its host lazily on first use, not at import time, so
// module evaluation never reads host exports before lazy mocks initialize.
import {
  bindClaudeWorkerHost,
  type ClaudeWorkerHost,
} from '@canopy/desktop-shared/node/claude/claude-worker/claude-worker-host';
import {
  DefaultClaudeWorkerSessionService as SharedDefaultClaudeWorkerSessionService,
  getClaudeWorkerSessionService as getSharedClaudeWorkerSessionService,
  type ClaudeWorkerRunRequest,
  type ClaudeWorkerRunResult,
} from '@canopy/desktop-shared/node/claude/claude-worker/claude-worker-session-service';
import { PIPELINE_AGENT_ACTION_TOOL_KEYS } from '../canopy-tools/pipeline-agent-actions';
import { ensureClaudeWorkspaceTrust } from './claude-workspace-trust';
import { buildClaudeTerminalLaunchConfig } from './claude-terminal-settings';
import { getDesktopIntegrationServer } from './desktop-integration-server';
import {
  isAllowedClaudeTerminalTranscriptPath,
  syncClaudeTerminalTranscript,
} from './claude-terminal-transcript-sync';
import { getDaemonClaudeWorkerRuntime } from '../canopy-runtime/daemon-claude-worker-runtime-route';
import { readPreferencesFile } from '../lib/preferences-store';
import {
  getConfiguredClaudeWorkerConcurrencyLimit,
  getEffectiveClaudeWorkerConcurrencyLimit,
  isClaudeTuiWorkersEnabled,
} from '../lib/claude-tui-workers';
import { spawnPlacedManagedTerminal } from '../services/terminal-service';
import { workerTerminal } from '../terminal/worker-terminal';
import { getExecutionObservabilityIngest } from '../observability/ingest';
import { getCachedClaudeAuthStatusObserved } from '../auth/provider-auth-state';
import { createApprovalSession } from '../approvals/approval-service';
import {
  configureClaudeWorkerSlots,
  legacyClaudeWorkerLimit,
} from '../lib/claude-worker-slots';

let mainHost: ClaudeWorkerHost | null = null;

function ensureMainClaudeWorkerHostBound(): void {
  if (mainHost) return;
  const host: ClaudeWorkerHost = {
    PIPELINE_AGENT_ACTION_TOOL_KEYS,
    workerTerminal,
    ensureClaudeWorkspaceTrust: (...args) =>
      ensureClaudeWorkspaceTrust(...args),
    buildClaudeTerminalLaunchConfig: (...args) =>
      buildClaudeTerminalLaunchConfig(...args),
    getDesktopIntegrationServer: () => getDesktopIntegrationServer(),
    isAllowedClaudeTerminalTranscriptPath: (...args) =>
      isAllowedClaudeTerminalTranscriptPath(...args),
    syncClaudeTerminalTranscript: (...args) =>
      syncClaudeTerminalTranscript(...args),
    // Core-daemon keeps each worker's runtime folder (CAN-9909 W-a1').
    claudeWorkerRuntime: () => getDaemonClaudeWorkerRuntime(),
    readPreferencesFile: () => readPreferencesFile(),
    // Shared budget with daemon-routed helpers (CAN-9909 B4 Batch 2).
    getEffectiveClaudeWorkerConcurrencyLimit: (...args) =>
      legacyClaudeWorkerLimit(
        getEffectiveClaudeWorkerConcurrencyLimit(...args),
      ),
    isClaudeTuiWorkersEnabled: () => isClaudeTuiWorkersEnabled(),
    spawnPlacedManagedTerminal: (...args) =>
      spawnPlacedManagedTerminal(...args),
    getExecutionObservabilityIngest: () => getExecutionObservabilityIngest(),
    getCachedClaudeAuthStatusObserved: (...args) =>
      getCachedClaudeAuthStatusObserved(...args),
    createApprovalSession: (...args) => createApprovalSession(...args),
  };
  bindClaudeWorkerHost(host);
  mainHost = host;
  configureClaudeWorkerSlots({
    // The configured limit, not the retained host's effective one (which is
    // 0 on daemon-hosted chat builds where only daemon helpers run).
    limit: async () =>
      getConfiguredClaudeWorkerConcurrencyLimit(
        await readPreferencesFile().catch(() => null),
      ),
    legacyActive: () =>
      getSharedClaudeWorkerSessionService().activeWorkerCount(),
    onDaemonSlotReleased: () => {
      getSharedClaudeWorkerSessionService().refreshQueue();
    },
  });
}

export const DefaultClaudeWorkerSessionService: typeof SharedDefaultClaudeWorkerSessionService =
  new Proxy(SharedDefaultClaudeWorkerSessionService, {
    construct(Target) {
      ensureMainClaudeWorkerHostBound();
      return new Target();
    },
  });
export type DefaultClaudeWorkerSessionService =
  SharedDefaultClaudeWorkerSessionService;

export function getClaudeWorkerSessionService(): DefaultClaudeWorkerSessionService {
  ensureMainClaudeWorkerHostBound();
  return getSharedClaudeWorkerSessionService();
}

export type { ClaudeWorkerRunRequest, ClaudeWorkerRunResult };
