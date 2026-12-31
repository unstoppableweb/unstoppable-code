/* eslint-disable @typescript-eslint/no-require-imports */
import { join } from 'node:path';
import type * as AgentSessionRuntime from '@canopy/desktop-shared/node/agent/session/runtime';
import type * as CodexProviderRuntime from '@canopy/desktop-shared/node/agent/providers/codex/runtime';
import type * as CodexSeedWriter from '@canopy/core-runtime/node/agent/providers/codex/reconstruction-seed-writer';
import type * as CanopyPaths from '@canopy/execution-engine/canopy-paths';
import type * as CommandOutputSpools from '@canopy/core-runtime/node/chat/storage/command-output-spools';
import type * as AntigravityRuntime from '@canopy/desktop-shared/node/agent/providers/antigravity/runtime';
import type * as CopilotRuntime from '@canopy/desktop-shared/node/agent/providers/copilot/runtime';
import type * as CursorRuntime from '@canopy/desktop-shared/node/agent/providers/cursor/runtime';
import type * as OpenCodeRuntime from '@canopy/desktop-shared/node/agent/providers/opencode/runtime';
import type * as DesktopProvidersHost from '../main/agent-host-adapters/desktop-agent-providers-host';
import type * as DesktopSessionHost from '../main/agent-host-adapters/desktop-agent-session-host';
import type * as DesktopCodexHost from '../main/agent-host-adapters/desktop-codex-provider-host';
import type * as TurnFrames from '../main/lib/chat-host-ports/turn-frames';
import type * as ChatStateService from '../main/services/chat-state-service';
import type * as ClaudeRuntimeAssembler from '@canopy/desktop-shared/node/agent/providers/claude/runtime';
import type * as DesktopClaudeRuntimeHost from '../main/agent-host-adapters/desktop-claude-runtime-host';
import type * as DesktopClaudeSessionHost from '../main/agent-host-adapters/desktop-claude-session-host';

globalThis.__canopyAgentSessionHostPortTestResolver = (): ReturnType<
  typeof DesktopSessionHost.createDesktopAgentSessionHostPort
> => {
  const { createDesktopAgentSessionHostPort } =
    require('../main/agent-host-adapters/desktop-agent-session-host') as typeof DesktopSessionHost;
  const { desktopChatTurnFrameSink } =
    require('../main/lib/chat-host-ports/turn-frames') as typeof TurnFrames;
  const { getChatStateService } =
    require('../main/services/chat-state-service') as typeof ChatStateService;
  return createDesktopAgentSessionHostPort({
    turnFrames: {
      ingestProviderEventWithResult: (frame) =>
        desktopChatTurnFrameSink(
          getChatStateService(),
        ).ingestProviderEventWithResult(frame),
    },
  });
};

globalThis.__canopyAgentSessionRuntimeTestResolver = (): ReturnType<
  typeof AgentSessionRuntime.createAgentSessionRuntime
> => {
  const { createAgentSessionRuntime } =
    require('@canopy/desktop-shared/node/agent/session/runtime') as typeof AgentSessionRuntime;
  return createAgentSessionRuntime();
};

globalThis.__canopyClaudeRuntimeHostPortTestResolver = (): ReturnType<
  typeof DesktopClaudeRuntimeHost.createDesktopClaudeRuntimeHostPort
> => {
  const { createDesktopClaudeRuntimeHostPort } =
    require('../main/agent-host-adapters/desktop-claude-runtime-host') as typeof DesktopClaudeRuntimeHost;
  return createDesktopClaudeRuntimeHostPort();
};

globalThis.__canopyClaudeSessionHostTestFactory = (): ReturnType<
  typeof DesktopClaudeSessionHost.createDesktopClaudeSessionHostPort
> => {
  const { createDesktopClaudeSessionHostPort } =
    require('../main/agent-host-adapters/desktop-claude-session-host') as typeof DesktopClaudeSessionHost;
  return createDesktopClaudeSessionHostPort();
};

globalThis.__canopyClaudeRuntimeTestResolver = (): ReturnType<
  typeof ClaudeRuntimeAssembler.createClaudeRuntime
> => {
  const { createClaudeRuntime } =
    require('@canopy/desktop-shared/node/agent/providers/claude/runtime') as typeof ClaudeRuntimeAssembler;
  return createClaudeRuntime();
};

type ProviderHostFactory =
  typeof DesktopProvidersHost.createDesktopAgentProviderHostPorts;

const providerHostPorts = new WeakMap<
  ProviderHostFactory,
  ReturnType<ProviderHostFactory>
>();

function desktopProviderHostPorts(): ReturnType<ProviderHostFactory> {
  const { createDesktopAgentProviderHostPorts } =
    require('../main/agent-host-adapters/desktop-agent-providers-host') as typeof DesktopProvidersHost;
  let ports = providerHostPorts.get(createDesktopAgentProviderHostPorts);
  if (!ports) {
    ports = createDesktopAgentProviderHostPorts();
    providerHostPorts.set(createDesktopAgentProviderHostPorts, ports);
  }
  return ports;
}

globalThis.__canopyAntigravityHostPortTestResolver =
  (): ReturnType<ProviderHostFactory>['antigravity'] =>
    desktopProviderHostPorts().antigravity;
globalThis.__canopyAntigravityRuntimeTestResolver = (): ReturnType<
  typeof AntigravityRuntime.createAntigravityProviderRuntime
> => {
  const { createAntigravityProviderRuntime } =
    require('@canopy/desktop-shared/node/agent/providers/antigravity/runtime') as typeof AntigravityRuntime;
  return createAntigravityProviderRuntime();
};

globalThis.__canopyCopilotHostPortTestResolver =
  (): ReturnType<ProviderHostFactory>['copilot'] =>
    desktopProviderHostPorts().copilot;
globalThis.__canopyCopilotRuntimeTestResolver = (): ReturnType<
  typeof CopilotRuntime.createCopilotProviderRuntime
> => {
  const { createCopilotProviderRuntime } =
    require('@canopy/desktop-shared/node/agent/providers/copilot/runtime') as typeof CopilotRuntime;
  return createCopilotProviderRuntime();
};

globalThis.__canopyCursorHostPortTestResolver =
  (): ReturnType<ProviderHostFactory>['cursor'] =>
    desktopProviderHostPorts().cursor;
globalThis.__canopyCursorRuntimeTestResolver = (): ReturnType<
  typeof CursorRuntime.createCursorProviderRuntime
> => {
  const { createCursorProviderRuntime } =
    require('@canopy/desktop-shared/node/agent/providers/cursor/runtime') as typeof CursorRuntime;
  return createCursorProviderRuntime();
};

globalThis.__canopyOpenCodeHostPortTestResolver =
  (): ReturnType<ProviderHostFactory>['opencode'] =>
    desktopProviderHostPorts().opencode;
globalThis.__canopyOpenCodeRuntimeTestResolver = (): ReturnType<
  typeof OpenCodeRuntime.createOpenCodeProviderRuntime
> => {
  const { createOpenCodeProviderRuntime } =
    require('@canopy/desktop-shared/node/agent/providers/opencode/runtime') as typeof OpenCodeRuntime;
  return createOpenCodeProviderRuntime();
};

globalThis.__canopyCodexProviderHostPortTestResolver = (): ReturnType<
  typeof DesktopCodexHost.createDesktopCodexProviderHostPort
> => {
  const { createDesktopCodexProviderHostPort } =
    require('../main/agent-host-adapters/desktop-codex-provider-host') as typeof DesktopCodexHost;
  const port = createDesktopCodexProviderHostPort();
  const { createCommandOutputSpools } =
    require('@canopy/core-runtime/node/chat/storage/command-output-spools') as typeof CommandOutputSpools;
  const { getCanopyDataDir } =
    require('@canopy/execution-engine/canopy-paths') as typeof CanopyPaths;
  const createDefaultCommandOutputSpools =
    (): CommandOutputSpools.DelegationCommandSpools =>
      createCommandOutputSpools({
        root: () => join(getCanopyDataDir(), 'delegation-transcript-spools'),
        principal: 'daemon',
      });
  return {
    ...port,
    delegation: { ...port.delegation, createDefaultCommandOutputSpools },
  };
};

globalThis.__canopyCodexProviderRuntimeTestResolver = (): ReturnType<
  typeof CodexProviderRuntime.createCodexProviderRuntime
> => {
  const { createCodexProviderRuntime } =
    require('@canopy/desktop-shared/node/agent/providers/codex/runtime') as typeof CodexProviderRuntime;
  const { publishCodexReconstructionSeed: publish } =
    require('@canopy/core-runtime/node/agent/providers/codex/reconstruction-seed-writer') as typeof CodexSeedWriter;
  const { getCanopyDataDir } =
    require('@canopy/execution-engine/canopy-paths') as typeof CanopyPaths;
  return createCodexProviderRuntime((items) =>
    publish(getCanopyDataDir(), items),
  );
};
