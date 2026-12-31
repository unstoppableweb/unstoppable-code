import {
  configureAgentHostHooks,
  type AgentHostHooks,
} from '@canopy/core-runtime/node/agent/host-hooks';
import {
  configureCodexProviderRuntime,
  hasCodexProviderRuntime,
  type CodexProviderRuntimePort,
} from '@canopy/core-runtime/node/agent/providers/codex';
import {
  configureAgentSessionHostPort,
  configureAgentSessionRuntime,
  hasAgentSessionHostPort,
  type AgentSessionRuntimePort,
} from '@canopy/core-runtime/node/agent/session';
import type { PreferencesData } from '@canopy/protocol/preferences';
import {
  createDaemonAgentSessionHostPort,
  DaemonClaudeHostPortRefusedError,
  narrow,
} from './agent-claude-host-ports';

export interface DaemonSessionTurnReader {
  readPreferences(): Promise<PreferencesData> | undefined;
  readonly publishClaudeModSurfacePush?: AgentHostHooks['publishClaudeModSurfacePush'];
}

const readers = new Set<DaemonSessionTurnReader>();

let installed = false;

function readPreferences(): Promise<PreferencesData> {
  for (const reader of readers) {
    const read = reader.readPreferences();
    if (read) return read;
  }
  throw new DaemonClaudeHostPortRefusedError('readPreferences');
}

export function installDaemonAgentSessionHost(
  reader: DaemonSessionTurnReader,
  sessionRuntime: Partial<AgentSessionRuntimePort>,
): void {
  if (!installed) {
    if (hasAgentSessionHostPort() || hasCodexProviderRuntime())
      throw new DaemonClaudeHostPortRefusedError('install');
    configureAgentSessionRuntime(
      narrow<AgentSessionRuntimePort>(
        'AgentSessionRuntimePort',
        sessionRuntime,
      ),
    );
    configureAgentHostHooks({
      wakeLock: { acquire: () => undefined, release: () => undefined },
      publishClaudeModSurfacePush: (update) => {
        for (const each of readers) each.publishClaudeModSurfacePush?.(update);
      },
      publishModelGatewayCredentialChanged: () => undefined,
      tellOfLostDelegateResults: () => Promise.resolve(),
    });
    configureCodexProviderRuntime(
      narrow<CodexProviderRuntimePort>('CodexProviderRuntimePort', {
        getCodexGatewayProxyService: () =>
          narrow<
            ReturnType<CodexProviderRuntimePort['getCodexGatewayProxyService']>
          >('codexGatewayProxy', {
            unregisterRoutesForSession: () => undefined,
          }),
      }),
    );
    configureAgentSessionHostPort(
      createDaemonAgentSessionHostPort({
        log: { warn: () => undefined, error: () => undefined },
        turnFrames: {
          ingestProviderEventWithResult: () =>
            Promise.resolve({
              outcome: 'not_ingested',
              reason: 'chat_state_not_composed',
              published: false,
            }),
        },
        readPreferences,
      }),
    );
    installed = true;
  }
  readers.add(reader);
}
