import type { AgentProviderHostTypeAugmentationsLoaded } from '@canopy/desktop-shared/node/agent/providers/host-type-augmentations';
import type { AntigravityHostPort } from '@canopy/core-runtime/node/agent/providers/antigravity';
import type { CopilotHostPort } from '@canopy/core-runtime/node/agent/providers/copilot';
import type { OpenCodeHostPort } from '@canopy/core-runtime/node/agent/providers/opencode';
import type { ProviderHostLoggingPort } from '@canopy/core-runtime/node/agent/providers/shared';

import { currentAgentWorkerContext } from '@canopy/desktop-shared/node/lib/agent-worker-context';
import { spawnProviderProcess } from '../agent-runs/provider-process-host';
import { isAntigravityConnectionEnabled } from '../antigravity/connection';
import { authorizeCursorMcpTool } from '@canopy/desktop-shared/node/cursor/tool-approval';
import {
  logMainProcessError,
  logMainProcessInfo,
  logMainProcessWarn,
} from '../lib/main-process-logging';
import { getWorktreeDataDir } from '../lib/paths';
import { resolveWorktreeTargetIds } from '../lib/resolve-worktree';
import { getMcpHttpProxyService } from '../mcp/http-proxy-service';
import { createMcpToolArgumentClassifier } from '../opencode/schema-validation';
import { resolveEffectiveChatPluginContext } from '../plugins/global-plugin-overlay';
import { resolvePlugins } from '../plugins/plugin-resolver';
import { sessionOnly } from './session-only-port';

export type _DesktopAgentProvidersAugmentations =
  AgentProviderHostTypeAugmentationsLoaded;

const loggingPort: ProviderHostLoggingPort = {
  info: (message, context) => logMainProcessInfo(message, context),
  warn: (message, context) => logMainProcessWarn(message, context),
  error: (message, context) => logMainProcessError(message, context),
};

export interface DesktopAgentProviderHostPorts {
  readonly antigravity: AntigravityHostPort;
  readonly copilot: CopilotHostPort;
  readonly opencode: OpenCodeHostPort;
}

export function createDesktopAgentProviderHostPorts(): DesktopAgentProviderHostPorts {
  const antigravity: AntigravityHostPort = {
    logging: loggingPort,
    connection: {
      isAntigravityConnectionEnabled,
      markAntigravityCatalogStale: () =>
        sessionOnly('antigravity.connection.markAntigravityCatalogStale'),
      openAntigravityRuntime: () =>
        sessionOnly('antigravity.connection.openAntigravityRuntime'),
    },
    mcp: {
      getMcpHttpProxyService,
      getStdioMcpBroker: async () => {
        const { getCodexRuntimeService } =
          await import('../codex/runtime-service');
        return getCodexRuntimeService();
      },
      createMcpToolArgumentClassifier,
      authorizeCursorMcpTool,
    },
    plugins: {
      resolveEffectiveChatPluginContext,
      resolvePlugins,
      buildCursorCapabilityProjection: () =>
        sessionOnly('antigravity.plugins.buildCursorCapabilityProjection'),
    },
    get interfaceAdapter(): never {
      return sessionOnly('antigravity.interfaceAdapter');
    },
    get workerContext(): never {
      return sessionOnly('antigravity.workerContext');
    },
    get delegation(): never {
      return sessionOnly('antigravity.delegation');
    },
    get tools(): never {
      return sessionOnly('antigravity.tools');
    },
    get workspace(): never {
      return sessionOnly('antigravity.workspace');
    },
  };

  const copilot: CopilotHostPort = {
    logging: loggingPort,
    get interfaceAdapter(): never {
      return sessionOnly('copilot.interfaceAdapter');
    },
    get workerContext(): never {
      return sessionOnly('copilot.workerContext');
    },
    get connection(): never {
      return sessionOnly('copilot.connection');
    },
    get approvals(): never {
      return sessionOnly('copilot.approvals');
    },
    get mcp(): never {
      return sessionOnly('copilot.mcp');
    },
    get delegation(): never {
      return sessionOnly('copilot.delegation');
    },
    get tools(): never {
      return sessionOnly('copilot.tools');
    },
    get plugins(): never {
      return sessionOnly('copilot.plugins');
    },
    get workspace(): never {
      return sessionOnly('copilot.workspace');
    },
  };

  const opencode: OpenCodeHostPort = {
    logging: loggingPort,
    workerContext: {
      assertAgentWorkerContext: () =>
        sessionOnly('opencode.workerContext.assertAgentWorkerContext'),
      currentAgentWorkerContext,
      spawnProviderProcess,
    },
    mcp: {
      getMcpHttpProxyService: () =>
        sessionOnly('opencode.mcp.getMcpHttpProxyService'),
      getStdioMcpBroker: async () => {
        const { getCodexRuntimeService } =
          await import('../codex/runtime-service');
        return getCodexRuntimeService();
      },
      validateOpenCodeMcpSchema: () =>
        sessionOnly('opencode.mcp.validateOpenCodeMcpSchema'),
    },
    workspace: {
      getWorktreeDataDir,
      resolveWorktreeTargetIds,
      isCoworkWorkspace: () =>
        sessionOnly('opencode.workspace.isCoworkWorkspace'),
      readPreferencesFile: () =>
        sessionOnly('opencode.workspace.readPreferencesFile'),
      resolveLocalMemoryPolicy: () =>
        sessionOnly('opencode.workspace.resolveLocalMemoryPolicy'),
      readChatTabsFile: () =>
        sessionOnly('opencode.workspace.readChatTabsFile'),
      readChatTranscript: () =>
        sessionOnly('opencode.workspace.readChatTranscript'),
      publishOpenCodePlanProposal: () =>
        sessionOnly('opencode.workspace.publishOpenCodePlanProposal'),
      recordSessionDiagnostic: () =>
        sessionOnly('opencode.workspace.recordSessionDiagnostic'),
    },
    get interfaceAdapter(): never {
      return sessionOnly('opencode.interfaceAdapter');
    },
    get connection(): never {
      return sessionOnly('opencode.connection');
    },
    get approvals(): never {
      return sessionOnly('opencode.approvals');
    },
    get delegation(): never {
      return sessionOnly('opencode.delegation');
    },
    get tools(): never {
      return sessionOnly('opencode.tools');
    },
    get plugins(): never {
      return sessionOnly('opencode.plugins');
    },
  };

  return { antigravity, copilot, opencode };
}
