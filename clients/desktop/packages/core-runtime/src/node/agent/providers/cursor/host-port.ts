/*
 * What the Cursor provider runtime asks of the host process
 * (CAN-9909, Lane 3 PR 6).
 */
import type { AgentProvider } from '../../session/types';
import { createPortSlot } from '../port-slot';
import type {
  AgentWorkerContextSnapshot,
  ProviderDelegationHostCommon,
  ProviderHostLoggingPort,
  ProviderHostType,
  ProviderMcpHttpProxyService,
} from '../shared-host-types';

export interface CursorHostPort {
  readonly logging: ProviderHostLoggingPort;
  readonly workerContext: {
    assertAgentWorkerContext(entry: string): AgentWorkerContextSnapshot;
    readonly spawnProviderProcess: ProviderHostType<'providerProcessSpawner'>;
  };
  readonly session: {
    /**
     * Temporary seam until PR 4a moves `claude-approval-adapter` and
     * `cursor-session.ts` moves into `desktop-shared/node/agent/providers/cursor`.
     */
    loadCursorProviderClass(): Promise<{
      readonly CursorProvider: new () => AgentProvider;
    }>;
  };
  readonly connection: {
    getManagedCursorRuntime(
      signal: AbortSignal,
      environment?: unknown,
      options?: { readonly homeOverlay?: string },
    ): Promise<{
      launch: ProviderHostType<'cursorLaunch'>;
      env: NodeJS.ProcessEnv;
      target: ProviderHostType<'cursorRuntimeTarget'>;
    }>;
    verifyCursorVersion(
      providerProcess: ProviderHostType<'cursorProviderProcess'>,
      launch: ProviderHostType<'cursorLaunch'>,
      env: NodeJS.ProcessEnv,
      signal: AbortSignal,
    ): Promise<void>;
  };
  readonly mcp: {
    getMcpHttpProxyService(): ProviderMcpHttpProxyService;
  };
  readonly delegation: ProviderDelegationHostCommon;
  readonly plugins: {
    buildCursorCapabilityProjection(
      standaloneSkills: readonly ProviderHostType<'standaloneSkill'>[],
      plugins: readonly ProviderHostType<'pluginResolvedPath'>[],
      pluginsWithMcpServers: ReadonlySet<string>,
      cursorNotices: string[],
      warnings: string[],
      inherited?: ProviderHostType<'inheritedCursorCapabilities'>,
      additionalPluginMembers?: ReadonlySet<string>,
    ): ProviderHostType<'cursorCapabilityProjection'>;
  };
  readonly workspace: {
    readChatTabsFile(
      projectId: string,
      worktreeId: string,
      options?: {
        readonly chatIds?: readonly string[];
        readonly fullTranscript?: boolean;
      },
    ): Promise<{
      readonly tabs: readonly ProviderHostType<'persistedChatTab'>[];
    }>;
    buildTranscriptForkPrompt(
      tab: ProviderHostType<'persistedChatTab'>,
      providerLabel: 'Cursor' | 'Copilot' | 'Google',
      userMessageId?: string,
    ): string;
  };
}

export class CursorHostPortNotConfiguredError extends Error {
  constructor() {
    super('No agent host has configured its CursorHostPort.');
    this.name = 'CursorHostPortNotConfiguredError';
  }
}

export class CursorHostPortAlreadyConfiguredError extends Error {
  constructor() {
    super('Another agent host already configured its CursorHostPort.');
    this.name = 'CursorHostPortAlreadyConfiguredError';
  }
}

declare global {
  var __canopyCursorHostPortTestResolver: (() => CursorHostPort) | undefined;
}

const slot = createPortSlot<CursorHostPort>({
  readGlobalTestResolver: () => globalThis.__canopyCursorHostPortTestResolver,
  writeGlobalTestResolver: (resolver) => {
    globalThis.__canopyCursorHostPortTestResolver = resolver;
  },
  createNotConfiguredError: () => new CursorHostPortNotConfiguredError(),
  createAlreadyConfiguredError: () =>
    new CursorHostPortAlreadyConfiguredError(),
});

export const configureCursorHostPort = (port: CursorHostPort): void =>
  slot.configure(port);
export const hasCursorHostPort = (): boolean => slot.has();
export const cursorHostPort = (): CursorHostPort => slot.get();
export const setCursorHostPortTestResolver = (
  resolver: (() => CursorHostPort) | undefined,
): void => slot.setTestResolver(resolver);
export const resetCursorHostPortForTests = (): void => slot.resetForTests();
