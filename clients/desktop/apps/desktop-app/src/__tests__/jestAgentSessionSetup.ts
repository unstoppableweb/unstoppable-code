/* eslint-disable @typescript-eslint/no-require-imports */
import { join } from 'node:path';
import type * as AgentSessionPort from '@canopy/core-runtime/node/agent/session';
import type * as AntigravityPort from '@canopy/core-runtime/node/agent/providers/antigravity';
import type * as CopilotPort from '@canopy/core-runtime/node/agent/providers/copilot';
import type * as CursorPort from '@canopy/core-runtime/node/agent/providers/cursor';
import type * as OpenCodePort from '@canopy/core-runtime/node/agent/providers/opencode';
import type * as AgentSessionRuntime from '@canopy/desktop-shared/node/agent/session/runtime';
import type * as CodexProviderPort from '@canopy/core-runtime/node/agent/providers/codex';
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
import type * as ClaudeRuntimePorts from '@canopy/core-runtime/node/agent/providers/claude';
import type * as ClaudeRuntimeAssembler from '@canopy/desktop-shared/node/agent/providers/claude/runtime';
import type * as DesktopClaudeRuntimeHost from '../main/agent-host-adapters/desktop-claude-runtime-host';
import type * as DesktopClaudeSessionHost from '../main/agent-host-adapters/desktop-claude-session-host';

// Production getters rely on `canopy-runtime/desktop-runtime` installing the
// Electron host port and session runtime before any session runs. In Jest,
// unit tests often import session modules or main services directly without
// loading `desktop-runtime`, so install lazy test resolvers directly on the
// actual port module (matching `jestCodeGraphResourcesSetup.ts`). Because we
// configure the actual module without `jest.mock`, test files that partially
// mock `@canopy/core-runtime/node/agent/session` via `jest.requireActual`
// retain these lazy resolvers automatically.
const sessionPort = jest.requireActual<typeof AgentSessionPort>(
  '@canopy/core-runtime/node/agent/session',
);

sessionPort.setAgentSessionHostPortTestResolver(() => {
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
});

sessionPort.setAgentSessionRuntimeTestResolver(() => {
  const { createAgentSessionRuntime } =
    require('@canopy/desktop-shared/node/agent/session/runtime') as typeof AgentSessionRuntime;
  return createAgentSessionRuntime();
});

// The Claude runtime ports (CAN-9909, PR 4a): lazily answer from main's
// services and the in-process Claude runtime, as `desktop-runtime` does.
const claudePorts = jest.requireActual<typeof ClaudeRuntimePorts>(
  '@canopy/core-runtime/node/agent/providers/claude',
);

claudePorts.setClaudeRuntimeHostPortTestResolver(() => {
  const { createDesktopClaudeRuntimeHostPort } =
    require('../main/agent-host-adapters/desktop-claude-runtime-host') as typeof DesktopClaudeRuntimeHost;
  return createDesktopClaudeRuntimeHostPort();
});

// The moved Claude session's host members (PR 4b), as `desktop-runtime`
// installs them. Built on a case's first Claude session, so other cases never
// load main's session services; read from `globalThis`, so it also answers
// ports `desktop-runtime` configured at module load.
globalThis.__canopyClaudeSessionHostTestFactory = (): ReturnType<
  typeof DesktopClaudeSessionHost.createDesktopClaudeSessionHostPort
> => {
  const { createDesktopClaudeSessionHostPort } =
    require('../main/agent-host-adapters/desktop-claude-session-host') as typeof DesktopClaudeSessionHost;
  return createDesktopClaudeSessionHostPort();
};

claudePorts.setClaudeRuntimeTestResolver(() => {
  const { createClaudeRuntime } =
    require('@canopy/desktop-shared/node/agent/providers/claude/runtime') as typeof ClaudeRuntimeAssembler;
  return createClaudeRuntime();
});

type ProviderHostFactory =
  typeof DesktopProvidersHost.createDesktopAgentProviderHostPorts;

// Jest's lazy resolvers outlive isolated registries. Cache the ports only as
// long as the factory from their own registry is reachable.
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

const antigravityPort = jest.requireActual<typeof AntigravityPort>(
  '@canopy/core-runtime/node/agent/providers/antigravity',
);
antigravityPort.setAntigravityHostPortTestResolver(
  () => desktopProviderHostPorts().antigravity,
);
antigravityPort.setAntigravityRuntimeTestResolver(() => {
  const { createAntigravityProviderRuntime } =
    require('@canopy/desktop-shared/node/agent/providers/antigravity/runtime') as typeof AntigravityRuntime;
  return createAntigravityProviderRuntime();
});

const copilotPort = jest.requireActual<typeof CopilotPort>(
  '@canopy/core-runtime/node/agent/providers/copilot',
);
copilotPort.setCopilotHostPortTestResolver(
  () => desktopProviderHostPorts().copilot,
);
copilotPort.setCopilotRuntimeTestResolver(() => {
  const { createCopilotProviderRuntime } =
    require('@canopy/desktop-shared/node/agent/providers/copilot/runtime') as typeof CopilotRuntime;
  return createCopilotProviderRuntime();
});

const cursorPort = jest.requireActual<typeof CursorPort>(
  '@canopy/core-runtime/node/agent/providers/cursor',
);
cursorPort.setCursorHostPortTestResolver(
  () => desktopProviderHostPorts().cursor,
);
cursorPort.setCursorRuntimeTestResolver(() => {
  const { createCursorProviderRuntime } =
    require('@canopy/desktop-shared/node/agent/providers/cursor/runtime') as typeof CursorRuntime;
  return createCursorProviderRuntime();
});

const opencodePort = jest.requireActual<typeof OpenCodePort>(
  '@canopy/core-runtime/node/agent/providers/opencode',
);
opencodePort.setOpenCodeHostPortTestResolver(
  () => desktopProviderHostPorts().opencode,
);
opencodePort.setOpenCodeRuntimeTestResolver(() => {
  const { createOpenCodeProviderRuntime } =
    require('@canopy/desktop-shared/node/agent/providers/opencode/runtime') as typeof OpenCodeRuntime;
  return createOpenCodeProviderRuntime();
});

const codexPort = jest.requireActual<typeof CodexProviderPort>(
  '@canopy/core-runtime/node/agent/providers/codex',
);

codexPort.setCodexProviderHostPortTestResolver(() => {
  const { createDesktopCodexProviderHostPort } =
    require('../main/agent-host-adapters/desktop-codex-provider-host') as typeof DesktopCodexHost;
  const port = createDesktopCodexProviderHostPort();
  // core-daemon's own spool owner stands in for the daemon's
  // core.agent.commandSpool route (CAN-9909): the daemon principal over the
  // test data root, under the compiled rows.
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
  // The delegation group's getters answer module constants, so a spread
  // copy keeps every other member as it is.
  return {
    ...port,
    delegation: { ...port.delegation, createDefaultCommandOutputSpools },
  };
});

codexPort.setCodexProviderRuntimeTestResolver(() => {
  const { createCodexProviderRuntime } =
    require('@canopy/desktop-shared/node/agent/providers/codex/runtime') as typeof CodexProviderRuntime;
  // The daemon's own seed writer stands in for core-daemon (CAN-9909 P4a).
  const { publishCodexReconstructionSeed: publish } =
    require('@canopy/core-runtime/node/agent/providers/codex/reconstruction-seed-writer') as typeof CodexSeedWriter;
  const { getCanopyDataDir } =
    require('@canopy/execution-engine/canopy-paths') as typeof CanopyPaths;
  return createCodexProviderRuntime((items) =>
    publish(getCanopyDataDir(), items),
  );
});
