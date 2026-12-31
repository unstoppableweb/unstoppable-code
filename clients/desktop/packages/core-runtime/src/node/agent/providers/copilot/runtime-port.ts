/*
 * Copilot provider runtime port (CAN-9909, Lane 3 PR 6).
 */
import { createPortSlot } from '../port-slot';
import type {
  ProviderDelegateCanopyTools,
  ProviderDelegationNativePolicy,
  ProviderHostOptional,
  ProviderHostType,
  WorkerProviderRuntime,
} from '../shared-host-types';
import type { CopilotManagedRuntimeOptions } from './host-port';

export type CopilotSessionRuntimeOptions = Omit<
  CopilotManagedRuntimeOptions,
  'owner' | 'purpose'
>;

export interface CopilotWorkerRuntime extends WorkerProviderRuntime {
  readonly harness: 'copilot';
  openSessionRuntime(
    entry: string,
    options: CopilotSessionRuntimeOptions,
  ): Promise<ProviderHostType<'copilotRecipientHandle'>>;
  acknowledgeToolResult(
    scope: ProviderHostType<'deferredToolsReloadScopeKey'>,
    toolUseId: string,
  ): boolean;
}

export interface CopilotDelegationPreparation {
  readonly model: string;
  readonly profileDir: string;
  readonly tools: ProviderDelegationNativePolicy;
  readonly appTools?: ProviderDelegateCanopyTools;
  readonly retainedReadRoots: readonly string[];
  readonly plugins: readonly { path: string }[];
  readonly mcpServers: Readonly<
    Record<string, ProviderHostType<'claudeMcpServerConfig'>>
  >;
}

export interface CopilotRuntimePort {
  readonly getCopilotWorkerRuntime: () => CopilotWorkerRuntime;
  readonly createCopilotDelegationRunner: (options: {
    available(
      route: ProviderHostType<'resolvedAgentRouteSnapshot'>,
    ): Promise<ProviderHostType<'runnerAvailability'>>;
    prepare(
      context: ProviderHostType<'localDelegationContext'>,
    ): Promise<CopilotDelegationPreparation>;
    delegation?(
      context: ProviderHostType<'localDelegationContext'>,
    ): ProviderHostOptional<'delegationParent'>;
    reportError(error: unknown): void;
    transcriptPort?: ProviderHostType<'delegationTranscriptPort'>;
  }) => ProviderHostType<'localDelegationRunner'>;
  readonly buildCopilotMcpServers: (input: {
    mode?: 'default' | 'app-advisor';
    mainUrl?: string;
    uiUrl?: string;
    authToken?: string;
    definitions: Record<string, unknown>;
    cwd: string;
  }) => ProviderHostType<'copilotMcpServers'>;
}

export class CopilotRuntimeNotConfiguredError extends Error {
  constructor() {
    super('No agent host has configured its CopilotRuntimePort.');
    this.name = 'CopilotRuntimeNotConfiguredError';
  }
}

export class CopilotRuntimeAlreadyConfiguredError extends Error {
  constructor() {
    super('Another agent host already configured its CopilotRuntimePort.');
    this.name = 'CopilotRuntimeAlreadyConfiguredError';
  }
}

declare global {
  var __canopyCopilotRuntimeTestResolver:
    | (() => CopilotRuntimePort)
    | undefined;
}

const slot = createPortSlot<CopilotRuntimePort>({
  readGlobalTestResolver: () => globalThis.__canopyCopilotRuntimeTestResolver,
  writeGlobalTestResolver: (resolver) => {
    globalThis.__canopyCopilotRuntimeTestResolver = resolver;
  },
  createNotConfiguredError: () => new CopilotRuntimeNotConfiguredError(),
  createAlreadyConfiguredError: () =>
    new CopilotRuntimeAlreadyConfiguredError(),
});

export const configureCopilotRuntime = (runtime: CopilotRuntimePort): void =>
  slot.configure(runtime);
export const hasCopilotRuntime = (): boolean => slot.has();
export const copilotRuntime = (): CopilotRuntimePort => slot.get();
export const setCopilotRuntimeTestResolver = (
  resolver: (() => CopilotRuntimePort) | undefined,
): void => slot.setTestResolver(resolver);
export const resetCopilotRuntimeForTests = (): void => slot.resetForTests();

export const getCopilotWorkerRuntime: CopilotRuntimePort['getCopilotWorkerRuntime'] =
  () => copilotRuntime().getCopilotWorkerRuntime();
export const createCopilotDelegationRunner: CopilotRuntimePort['createCopilotDelegationRunner'] =
  (options) => copilotRuntime().createCopilotDelegationRunner(options);
export const buildCopilotMcpServers: CopilotRuntimePort['buildCopilotMcpServers'] =
  (input) => copilotRuntime().buildCopilotMcpServers(input);
