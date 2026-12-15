/*
 * OpenCode provider runtime port (CAN-9909, Lane 3 PR 6).
 */
import { createPortSlot } from '../port-slot';
import type {
  ProviderChildLedgerTools,
  ProviderDelegateCanopyTools,
  ProviderDelegationNativePolicy,
  ProviderHostOptional,
  ProviderHostType,
  WorkerProviderRuntime,
} from '../shared-host-types';
import type {
  OpenCodeAiCreditsAttribution,
  OpenCodeExecutionRuntimeHandle,
  OpenCodeExecutionRuntimeInput,
  OpenCodeProcessOwner,
} from './host-port';

export interface OpenCodeWorkerRuntime extends WorkerProviderRuntime {
  readonly harness: 'opencode';
}

export type OpenCodeWorkerRunEntry =
  | 'opencodeSessionTurn'
  | 'opencodeDelegationRunner';

export class OpenCodeProcessOutsideRunError extends Error {
  constructor(owner: { readonly kind: string; readonly id: string }) {
    super(
      `OpenCode processes for a ${owner.kind} start only inside that run (${owner.id}).`,
    );
    this.name = 'OpenCodeProcessOutsideRunError';
  }
}

export interface OpenCodeDelegationPreparation {
  readonly model: string;
  readonly attribution?: OpenCodeAiCreditsAttribution;
  readonly profileDir: string;
  readonly tools: ProviderDelegationNativePolicy;
  readonly retainedReadRoots?: readonly string[];
  readonly appTools?: ProviderDelegateCanopyTools;
  readonly plugins: readonly { path: string }[];
  readonly mcpServers: Readonly<
    Record<string, ProviderHostType<'claudeMcpServerConfig'>>
  >;
}

export interface OpenCodeRuntimePort {
  readonly getOpenCodeWorkerRuntime: () => OpenCodeWorkerRuntime;
  readonly openOpenCodeExecutionForWorkerRun: (
    entry: OpenCodeWorkerRunEntry,
    input: OpenCodeExecutionRuntimeInput,
  ) => Promise<OpenCodeExecutionRuntimeHandle>;
  readonly openCodeProcessOwner: (
    executionKind: 'agent' | 'pipeline' | undefined,
  ) => OpenCodeProcessOwner;
  readonly spawnOpenCodeProcessForWorkerRun: (
    request: ProviderHostType<'providerProcessRequest'>,
  ) => ProviderHostType<'providerProcess'>;
  readonly createOpenCodeDelegationRunner: (options: {
    available(
      route: ProviderHostType<'resolvedAgentRouteSnapshot'>,
    ): Promise<ProviderHostType<'runnerAvailability'>>;
    prepare(
      context: ProviderHostType<'localDelegationContext'>,
    ): Promise<OpenCodeDelegationPreparation>;
    delegation?(
      context: ProviderHostType<'localDelegationContext'>,
    ): ProviderHostOptional<'delegationParent'>;
    ledger?: (
      context: ProviderHostType<'localDelegationContext'>,
    ) => Promise<ProviderChildLedgerTools | undefined>;
    reportError(error: unknown): void;
    transcriptPort?: ProviderHostType<'delegationTranscriptPort'>;
  }) => ProviderHostType<'localDelegationRunner'>;
  readonly getOpenCodeSessionProfile: (scope: {
    projectId: string;
    worktreeId: string;
    chatId: string;
    cwd: string;
  }) => string;
  readonly openOpenCodeMcpRoutes: (input: {
    servers: readonly ProviderHostType<'openCodeMcpLaunch'>[];
    cwd: string;
    signal: AbortSignal;
    baseEnv: NodeJS.ProcessEnv;
    gate: (
      server: string,
      tool: string,
      args: unknown,
      callId: string,
    ) => Promise<boolean>;
  }) => Promise<{
    servers: ProviderHostType<'acpMcpServer'>[];
    dispose: () => Promise<void>;
  }>;
  readonly snapshotOpenCodeMcpTools: (
    servers: readonly ProviderHostType<'openCodeMcpLaunch'>[],
    identities: Readonly<Record<string, unknown>>,
    cwd: string,
    signal: AbortSignal,
    alreadyBrokered?: boolean,
    baseEnv?: NodeJS.ProcessEnv,
  ) => Promise<
    ProviderHostType<'openCodeCapabilitySnapshot'> extends { mcp: infer TMcp }
      ? TMcp
      : unknown
  >;
}

export class OpenCodeRuntimeNotConfiguredError extends Error {
  constructor() {
    super('No agent host has configured its OpenCodeRuntimePort.');
    this.name = 'OpenCodeRuntimeNotConfiguredError';
  }
}

export class OpenCodeRuntimeAlreadyConfiguredError extends Error {
  constructor() {
    super('Another agent host already configured its OpenCodeRuntimePort.');
    this.name = 'OpenCodeRuntimeAlreadyConfiguredError';
  }
}

declare global {
  var __canopyOpenCodeRuntimeTestResolver:
    | (() => OpenCodeRuntimePort)
    | undefined;
}

const slot = createPortSlot<OpenCodeRuntimePort>({
  readGlobalTestResolver: () => globalThis.__canopyOpenCodeRuntimeTestResolver,
  writeGlobalTestResolver: (resolver) => {
    globalThis.__canopyOpenCodeRuntimeTestResolver = resolver;
  },
  createNotConfiguredError: () => new OpenCodeRuntimeNotConfiguredError(),
  createAlreadyConfiguredError: () =>
    new OpenCodeRuntimeAlreadyConfiguredError(),
});

export const configureOpenCodeRuntime = (runtime: OpenCodeRuntimePort): void =>
  slot.configure(runtime);
export const hasOpenCodeRuntime = (): boolean => slot.has();
export const openCodeRuntime = (): OpenCodeRuntimePort => slot.get();
export const setOpenCodeRuntimeTestResolver = (
  resolver: (() => OpenCodeRuntimePort) | undefined,
): void => slot.setTestResolver(resolver);
export const resetOpenCodeRuntimeForTests = (): void => slot.resetForTests();

export const getOpenCodeWorkerRuntime: OpenCodeRuntimePort['getOpenCodeWorkerRuntime'] =
  () => openCodeRuntime().getOpenCodeWorkerRuntime();
export const openOpenCodeExecutionForWorkerRun: OpenCodeRuntimePort['openOpenCodeExecutionForWorkerRun'] =
  (entry, input) =>
    openCodeRuntime().openOpenCodeExecutionForWorkerRun(entry, input);
export const openCodeProcessOwner: OpenCodeRuntimePort['openCodeProcessOwner'] =
  (executionKind) => openCodeRuntime().openCodeProcessOwner(executionKind);
export const spawnOpenCodeProcessForWorkerRun: OpenCodeRuntimePort['spawnOpenCodeProcessForWorkerRun'] =
  (request) => openCodeRuntime().spawnOpenCodeProcessForWorkerRun(request);
export const createOpenCodeDelegationRunner: OpenCodeRuntimePort['createOpenCodeDelegationRunner'] =
  (options) => openCodeRuntime().createOpenCodeDelegationRunner(options);
export const getOpenCodeSessionProfile: OpenCodeRuntimePort['getOpenCodeSessionProfile'] =
  (scope) => openCodeRuntime().getOpenCodeSessionProfile(scope);
export const openOpenCodeMcpRoutes: OpenCodeRuntimePort['openOpenCodeMcpRoutes'] =
  (input) => openCodeRuntime().openOpenCodeMcpRoutes(input);
export const snapshotOpenCodeMcpTools: OpenCodeRuntimePort['snapshotOpenCodeMcpTools'] =
  (servers, identities, cwd, signal, alreadyBrokered, baseEnv) =>
    openCodeRuntime().snapshotOpenCodeMcpTools(
      servers,
      identities,
      cwd,
      signal,
      alreadyBrokered,
      baseEnv,
    );
