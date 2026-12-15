/*
 * Cursor provider runtime port (CAN-9909, Lane 3 PR 6).
 */
import type { AgentChatTarget } from '../../session/types';
import { createPortSlot } from '../port-slot';
import type {
  ProviderDelegateCanopyTools,
  ProviderDelegationNativePolicy,
  ProviderHostOptional,
  ProviderHostType,
  WorkerProviderRuntime,
} from '../shared-host-types';

export interface CursorWorkerRuntime extends WorkerProviderRuntime {
  readonly harness: 'cursor';
}

export interface CursorMcpCapabilities {
  readonly http?: boolean;
  readonly sse?: boolean;
}

export interface CursorForkContextHandle {
  prompt(
    profile: string,
    sessionId: string,
    userMessageId?: string,
  ): Promise<string>;
  delivered(profile: string, sessionId: string): Promise<void>;
}

export interface CursorDelegationPreparation {
  readonly model: string;
  readonly profileDir: string;
  readonly tools: ProviderDelegationNativePolicy;
  readonly appTools?: ProviderDelegateCanopyTools;
  readonly plugins: readonly { path: string }[];
  readonly mcpServers: Readonly<
    Record<string, ProviderHostType<'claudeMcpServerConfig'>>
  >;
  bindMcpGates(gates: ProviderHostType<'cursorTurnGates'>): void;
}

export interface CursorRuntimePort {
  readonly getCursorWorkerRuntime: () => CursorWorkerRuntime;
  readonly cursorProcessForWorkerRun: (
    entry: string,
  ) => ProviderHostType<'cursorProviderProcess'>;
  readonly createCursorDelegationRunner: (options: {
    available(
      route: ProviderHostType<'resolvedAgentRouteSnapshot'>,
    ): Promise<ProviderHostType<'runnerAvailability'>>;
    prepare(
      context: ProviderHostType<'localDelegationContext'>,
    ): Promise<CursorDelegationPreparation>;
    delegation?(
      context: ProviderHostType<'localDelegationContext'>,
    ): ProviderHostOptional<'delegationParent'>;
    reportError(error: unknown): void;
    transcriptPort?: ProviderHostType<'delegationTranscriptPort'>;
  }) => ProviderHostType<'localDelegationRunner'>;
  readonly createCursorForkContext: (
    scope: AgentChatTarget,
  ) => CursorForkContextHandle;
  readonly resolveMcpExecutable: (
    command: string,
    pathValue: string | undefined,
    cwd: string,
    fallbackCwd: string,
  ) => Promise<string | null>;
  readonly recordCursorMcpCapabilities: (
    capabilities: CursorMcpCapabilities | undefined,
  ) => void;
  readonly cursorMcpCapabilities: () => CursorMcpCapabilities;
}

export class CursorRuntimeNotConfiguredError extends Error {
  constructor() {
    super('No agent host has configured its CursorRuntimePort.');
    this.name = 'CursorRuntimeNotConfiguredError';
  }
}

export class CursorRuntimeAlreadyConfiguredError extends Error {
  constructor() {
    super('Another agent host already configured its CursorRuntimePort.');
    this.name = 'CursorRuntimeAlreadyConfiguredError';
  }
}

declare global {
  var __canopyCursorRuntimeTestResolver: (() => CursorRuntimePort) | undefined;
}

const slot = createPortSlot<CursorRuntimePort>({
  readGlobalTestResolver: () => globalThis.__canopyCursorRuntimeTestResolver,
  writeGlobalTestResolver: (resolver) => {
    globalThis.__canopyCursorRuntimeTestResolver = resolver;
  },
  createNotConfiguredError: () => new CursorRuntimeNotConfiguredError(),
  createAlreadyConfiguredError: () => new CursorRuntimeAlreadyConfiguredError(),
});

export const configureCursorRuntime = (runtime: CursorRuntimePort): void =>
  slot.configure(runtime);
export const hasCursorRuntime = (): boolean => slot.has();
export const cursorRuntime = (): CursorRuntimePort => slot.get();
export const setCursorRuntimeTestResolver = (
  resolver: (() => CursorRuntimePort) | undefined,
): void => slot.setTestResolver(resolver);
export const resetCursorRuntimeForTests = (): void => slot.resetForTests();

export const getCursorWorkerRuntime: CursorRuntimePort['getCursorWorkerRuntime'] =
  () => cursorRuntime().getCursorWorkerRuntime();
export const cursorProcessForWorkerRun: CursorRuntimePort['cursorProcessForWorkerRun'] =
  (entry) => cursorRuntime().cursorProcessForWorkerRun(entry);
export const createCursorDelegationRunner: CursorRuntimePort['createCursorDelegationRunner'] =
  (options) => cursorRuntime().createCursorDelegationRunner(options);
export const createCursorForkContext: CursorRuntimePort['createCursorForkContext'] =
  (scope) => cursorRuntime().createCursorForkContext(scope);
export const resolveMcpExecutable: CursorRuntimePort['resolveMcpExecutable'] = (
  command,
  pathValue,
  cwd,
  fallbackCwd,
) => cursorRuntime().resolveMcpExecutable(command, pathValue, cwd, fallbackCwd);
export const recordCursorMcpCapabilities: CursorRuntimePort['recordCursorMcpCapabilities'] =
  (capabilities) => cursorRuntime().recordCursorMcpCapabilities(capabilities);
export const cursorMcpCapabilities: CursorRuntimePort['cursorMcpCapabilities'] =
  () => cursorRuntime().cursorMcpCapabilities();
