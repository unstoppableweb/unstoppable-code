/*
 * Antigravity provider runtime port (CAN-9909, Lane 3 PR 6).
 *
 * The implementation lives in `@canopy/desktop-shared/node/agent/providers/antigravity/*`.
 * Only the composing host (`desktop-runtime.ts` on Electron main, or the daemon
 * agent host) loads it at runtime and installs it here.
 */
import type { AgentSessionOptions } from '../../session/types';
import { createPortSlot } from '../port-slot';
import type {
  ProviderApprovalSessionHandle,
  ProviderChildLedgerTools,
  ProviderDelegateCanopyTools,
  ProviderDelegationNativePolicy,
  ProviderHostOptional,
  ProviderHostType,
  WorkerProviderRuntime,
} from '../shared-host-types';

export type AntigravityChildAdmission =
  | { readonly admitted: true }
  | { readonly admitted: false; readonly reason: string };

export type AntigravityNativeDiscoveryIsolation =
  | { readonly qualified: true }
  | { readonly qualified: false; readonly reason: string };

export const ANTIGRAVITY_DELEGATE_MODEL_REQUIRED =
  'Choose a Google subscription model.';

export interface AntigravityDelegationPreparation {
  readonly profileDir: string;
  readonly tools: ProviderDelegationNativePolicy;
  readonly appTools?: ProviderDelegateCanopyTools;
  readonly plugins: readonly { path: string }[];
  readonly mcpServers: Readonly<
    Record<string, ProviderHostType<'claudeMcpServerConfig'>>
  >;
}

export interface AntigravityDelegationHost {
  openRuntime(
    input: ProviderHostType<'antigravityOpenRuntimeInput'>,
  ): Promise<ProviderHostType<'antigravityRuntime'>>;
  connectionEnabled(): Promise<boolean>;
  connectionGeneration(): number;
  onDisconnect(listener: (generation: number) => void): () => void;
}

export interface AntigravitySelectedMcp {
  name: string;
  transport: 'http' | 'stdio';
  identity: string;
  server: ProviderHostType<'acpMcpServer'>;
  listedTools?: () => () =>
    | readonly ProviderHostType<'mcpSdkTool'>[]
    | undefined;
}

export interface AntigravityExtensionSnapshot {
  selections: ProviderHostType<'effectiveCapabilitySelections'>;
  content: ProviderHostType<'effectiveCapabilityContent'>;
  files(signal: AbortSignal): Promise<Record<string, string>>;
  selectedMcp: AntigravitySelectedMcp[];
  omitted: ProviderHostType<'effectiveCapabilityOmission'>[];
}

export interface AntigravityOpenedExtensions {
  servers: ProviderHostType<'acpMcpServer'>[];
  instructions: string;
  expandPrompt(text: string): string;
  snapshot: AntigravityExtensionSnapshot;
  close(): Promise<void>;
}

export type AntigravityToolListCache = Map<
  string,
  readonly ProviderHostType<'mcpSdkTool'>[]
>;

export interface AntigravityRuntimePort {
  readonly getAntigravityWorkerRuntime: () => WorkerProviderRuntime;
  readonly createAntigravityDelegationRunner: (options: {
    available(
      route: ProviderHostType<'resolvedAgentRouteSnapshot'>,
    ): Promise<ProviderHostType<'runnerAvailability'>>;
    prepare(
      context: ProviderHostType<'localDelegationContext'>,
    ): Promise<AntigravityDelegationPreparation>;
    delegation?(
      context: ProviderHostType<'localDelegationContext'>,
    ): ProviderHostOptional<'delegationParent'>;
    ledger?: (
      context: ProviderHostType<'localDelegationContext'>,
    ) => Promise<ProviderChildLedgerTools | undefined>;
    reportError(error: unknown): void;
    transcriptPort?: ProviderHostType<'delegationTranscriptPort'>;
    host?: AntigravityDelegationHost;
  }) => ProviderHostType<'localDelegationRunner'>;
  readonly antigravityChildCapabilityRefusal: (
    overlay: ProviderHostOptional<'materializedCapabilityOverlay'>,
  ) => string | undefined;
  readonly openAntigravityExtensions: (input: {
    sessionKey: string;
    options: AgentSessionOptions;
    approval: ProviderApprovalSessionHandle;
    signal: AbortSignal;
    planMode: boolean;
    stopTurn: () => void;
    ownsSessionResources: () => boolean;
    toolCallAllowed?: () => boolean;
    includeMcp?: boolean;
    skipUnsupportedMcp?: boolean;
  }) => Promise<AntigravityOpenedExtensions>;
  readonly captureAntigravityCapabilitySnapshot: (input: {
    appServers: readonly ProviderHostType<'acpMcpServer'>[];
    extensions: AntigravityExtensionSnapshot;
    grants: ProviderHostType<'effectiveCapabilityGrants'>;
    signal: AbortSignal;
    /** Ends discovery early: what has not finished is recorded as unavailable. */
    stop?: AbortSignal;
    toolLists?: AntigravityToolListCache;
    budgetMs?: number;
    historical?: boolean;
  }) => Promise<ProviderHostType<'effectiveCapabilitySnapshot'>>;
  readonly antigravityAdvertisedSchema: (
    schema: ProviderHostType<'jsonValue'>,
  ) => ProviderHostType<'jsonValue'>;
  readonly mcpToolDeclarationKey: (
    description: unknown,
    inputSchema: unknown,
  ) => string;
  readonly getAntigravityConnectionGeneration: () => number;
  readonly onAntigravityDisconnect: (
    listener: (generation: number) => void,
  ) => () => void;
  readonly retireAntigravityConnection: (disconnected: boolean) => void;
  readonly antigravityChildAdmission: () => AntigravityChildAdmission;
  readonly antigravityDelegateRawModel: (
    runtimeModelId: string,
  ) => string | undefined;
  readonly antigravityNativeDiscoveryIsolation: () => AntigravityNativeDiscoveryIsolation;
}

export class AntigravityRuntimeNotConfiguredError extends Error {
  constructor() {
    super('No agent host has configured its AntigravityRuntimePort.');
    this.name = 'AntigravityRuntimeNotConfiguredError';
  }
}

export class AntigravityRuntimeAlreadyConfiguredError extends Error {
  constructor() {
    super('Another agent host already configured its AntigravityRuntimePort.');
    this.name = 'AntigravityRuntimeAlreadyConfiguredError';
  }
}

declare global {
  var __canopyAntigravityRuntimeTestResolver:
    | (() => AntigravityRuntimePort)
    | undefined;
}

const slot = createPortSlot<AntigravityRuntimePort>({
  readGlobalTestResolver: () =>
    globalThis.__canopyAntigravityRuntimeTestResolver,
  writeGlobalTestResolver: (resolver) => {
    globalThis.__canopyAntigravityRuntimeTestResolver = resolver;
  },
  createNotConfiguredError: () => new AntigravityRuntimeNotConfiguredError(),
  createAlreadyConfiguredError: () =>
    new AntigravityRuntimeAlreadyConfiguredError(),
});

export const configureAntigravityRuntime = (
  runtime: AntigravityRuntimePort,
): void => slot.configure(runtime);
export const hasAntigravityRuntime = (): boolean => slot.has();
export const antigravityRuntime = (): AntigravityRuntimePort => slot.get();
export const setAntigravityRuntimeTestResolver = (
  resolver: (() => AntigravityRuntimePort) | undefined,
): void => slot.setTestResolver(resolver);
export const resetAntigravityRuntimeForTests = (): void => slot.resetForTests();

export const getAntigravityWorkerRuntime: AntigravityRuntimePort['getAntigravityWorkerRuntime'] =
  () => antigravityRuntime().getAntigravityWorkerRuntime();
export const createAntigravityDelegationRunner: AntigravityRuntimePort['createAntigravityDelegationRunner'] =
  (options) => antigravityRuntime().createAntigravityDelegationRunner(options);
export const antigravityChildCapabilityRefusal: AntigravityRuntimePort['antigravityChildCapabilityRefusal'] =
  (overlay) => antigravityRuntime().antigravityChildCapabilityRefusal(overlay);
export const openAntigravityExtensions: AntigravityRuntimePort['openAntigravityExtensions'] =
  (input) => antigravityRuntime().openAntigravityExtensions(input);
export const captureAntigravityCapabilitySnapshot: AntigravityRuntimePort['captureAntigravityCapabilitySnapshot'] =
  (input) => antigravityRuntime().captureAntigravityCapabilitySnapshot(input);
export const antigravityAdvertisedSchema: AntigravityRuntimePort['antigravityAdvertisedSchema'] =
  (schema) => antigravityRuntime().antigravityAdvertisedSchema(schema);
export const mcpToolDeclarationKey: AntigravityRuntimePort['mcpToolDeclarationKey'] =
  (description, inputSchema) =>
    antigravityRuntime().mcpToolDeclarationKey(description, inputSchema);
export const getAntigravityConnectionGeneration: AntigravityRuntimePort['getAntigravityConnectionGeneration'] =
  () => antigravityRuntime().getAntigravityConnectionGeneration();
export const onAntigravityDisconnect: AntigravityRuntimePort['onAntigravityDisconnect'] =
  (listener) => antigravityRuntime().onAntigravityDisconnect(listener);
export const retireAntigravityConnection: AntigravityRuntimePort['retireAntigravityConnection'] =
  (disconnected) =>
    antigravityRuntime().retireAntigravityConnection(disconnected);
export const antigravityChildAdmission: AntigravityRuntimePort['antigravityChildAdmission'] =
  () => antigravityRuntime().antigravityChildAdmission();
export const antigravityDelegateRawModel: AntigravityRuntimePort['antigravityDelegateRawModel'] =
  (runtimeModelId) =>
    antigravityRuntime().antigravityDelegateRawModel(runtimeModelId);
export const antigravityNativeDiscoveryIsolation: AntigravityRuntimePort['antigravityNativeDiscoveryIsolation'] =
  () => antigravityRuntime().antigravityNativeDiscoveryIsolation();
