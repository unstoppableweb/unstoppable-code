import type {
  CodexSpeedRouteObservation,
  CodexSpeedRouteDecision,
} from '@canopy/protocol/canopy-core';
import {
  CodexSpeedUnsupportedError,
  DEFAULT_CODEX_SPEED,
  readCodexSpeedRecord,
  type CodexSpeed,
} from '@canopy/execution-engine/lib/codex-speed';
import {
  classifyCodexSpeedRejection,
  describeCodexSpeedAvailability,
  supportsCodexPersistentEffort,
  type CodexSpeedRouteFacts,
  type CodexSpeedRouteProfile,
} from '@canopy/execution-engine/lib/codex-speed-availability';
import {
  codexServiceTierForModelConfig,
  type CodexServiceTier,
} from '@canopy/execution-engine/lib/codex-model-config';
import {
  getModelSource,
  resolveModelAlias,
  type AgentModelConfig,
  type AgentProviderType,
  type ModelHarness,
  type ModelHarnessSource,
} from '@canopy/desktop-shared/types';
import {
  codexProviderHostPort,
  codexSpeedRouteProfileFromObservation,
  type CodexSpeedAdmissionContract as CodexSpeedAdmission,
} from '@canopy/core-runtime/node/agent/providers/codex';

export type { CodexSpeedAdmission };

const FOREIGN_CODEX_ENVIRONMENT_KEYS: readonly string[] = [
  'OPENAI_API_KEY',
  'CODEX_API_KEY',
  'OPENAI_BASE_URL',
];

export interface CodexSpeedRouteEvidence {
  modelSelection?: 'explicit' | 'auto';
  selectedModel?: string | null;
  runtimeModel?: string | null;
  modelSource?: ModelHarnessSource | null;
  harness: ModelHarness | null | undefined;
  providerType?: AgentProviderType | null;
  gateway?: 'ai-credits' | 'org-gateway' | null;
  codexConfig?: Readonly<Record<string, unknown>> | null;
  environment?: Readonly<Record<string, string | undefined>> | null;
  mockProvider?: boolean;
  unresolvedRoute?: boolean;
}

function hasForeignEnvironment(
  environment: CodexSpeedRouteEvidence['environment'],
): boolean {
  if (!environment) return false;
  return FOREIGN_CODEX_ENVIRONMENT_KEYS.some(
    (key) => (environment[key] ?? '').trim().length > 0,
  );
}

function isProviderKey(key: string): boolean {
  return (
    key === 'model_provider' ||
    key === 'model_providers' ||
    key.startsWith('model_providers.')
  );
}

function hasProviderOverride(
  config: CodexSpeedRouteEvidence['codexConfig'],
): boolean {
  if (!config) return false;
  return Object.keys(config).some(isProviderKey);
}

function isAccountProxyProviderConfig(
  config: CodexSpeedRouteEvidence['codexConfig'],
): boolean {
  const proxyProviderId = codexProviderHostPort().accountProxy.codexProviderId;
  if (!config || config.model_provider !== proxyProviderId) {
    return false;
  }
  const providers = config.model_providers;
  if (
    providers !== undefined &&
    (typeof providers !== 'object' ||
      providers === null ||
      Object.keys(providers).some((id) => id !== proxyProviderId))
  ) {
    return false;
  }
  return Object.keys(config).every(
    (key) =>
      !isProviderKey(key) ||
      key === 'model_provider' ||
      key === 'model_providers' ||
      key.startsWith(`model_providers.${proxyProviderId}.`),
  );
}

function resolveEvidenceModelSource(
  evidence: CodexSpeedRouteEvidence,
): ModelHarnessSource | null {
  if (evidence.modelSource !== undefined) return evidence.modelSource;
  return evidence.selectedModel
    ? (getModelSource(evidence.selectedModel) ?? null)
    : null;
}

export function isNativeCodexProvider(
  config: CodexSpeedRouteEvidence['codexConfig'],
  environment: CodexSpeedRouteEvidence['environment'],
): boolean {
  return !hasForeignEnvironment(environment) && !hasProviderOverride(config);
}

export function observeCodexSpeedRoute(
  evidence: CodexSpeedRouteEvidence,
  daemonChat: boolean,
): CodexSpeedRouteObservation {
  const cursor =
    evidence.harness === 'cursor' || evidence.providerType === 'cursor';
  const ollama =
    !cursor &&
    (evidence.providerType === 'ollama' ||
      resolveEvidenceModelSource(evidence) === 'ollama');
  const codex = evidence.harness === 'codex';
  const inspect =
    codex &&
    !cursor &&
    !ollama &&
    !evidence.gateway &&
    !evidence.unresolvedRoute;
  const proxy =
    inspect &&
    !!evidence.codexConfig &&
    isAccountProxyProviderConfig(evidence.codexConfig);
  const mock = evidence.mockProvider === true;
  return {
    cursor,
    ollama,
    codex,
    gateway: evidence.gateway ?? null,
    unresolved: evidence.unresolvedRoute === true,
    proxy,
    providerOverride:
      inspect && !proxy && !mock && hasProviderOverride(evidence.codexConfig),
    foreignEnvironment:
      inspect &&
      (proxy || !mock) &&
      hasForeignEnvironment(evidence.environment),
    mock,
    daemonChat,
  };
}

export function classifyCodexSpeedRouteProfile(
  evidence: CodexSpeedRouteEvidence,
): CodexSpeedRouteProfile {
  return codexSpeedRouteProfileFromObservation(
    observeCodexSpeedRoute(evidence, false),
  );
}

export function buildCodexSpeedRouteFacts(
  evidence: CodexSpeedRouteEvidence,
  decision?: CodexSpeedRouteDecision,
): CodexSpeedRouteFacts {
  const selected = evidence.selectedModel ?? null;
  const runtimeModel = evidence.runtimeModel ?? selected;
  const equivalentModels: string[] = [];
  for (const candidate of selected
    ? [selected, resolveModelAlias(selected)]
    : []) {
    if (candidate !== runtimeModel && !equivalentModels.includes(candidate)) {
      equivalentModels.push(candidate);
    }
  }
  return {
    modelSelection: evidence.modelSelection ?? 'explicit',
    runtimeModel,
    equivalentModels,
    modelSource: resolveEvidenceModelSource(evidence),
    harness: evidence.harness ?? null,
    ...(decision ?? { routeProfile: classifyCodexSpeedRouteProfile(evidence) }),
  };
}

export function admitCodexSpeed(
  speed: CodexSpeed,
  evidence: CodexSpeedRouteEvidence,
): Promise<CodexSpeedAdmission> {
  return codexProviderHostPort().modelGatewayAndRouting.assertCodexSpeedAvailable(
    {
      speed,
      route: buildCodexSpeedRouteFacts(evidence),
    },
  );
}

export interface CodexPersistentAdmission {
  readonly generation: number;
  readonly route: CodexSpeedRouteFacts;
}

export class CodexPersistentUnavailableError extends Error {
  constructor() {
    super(
      "Couldn't confirm Persistent for this model and account. Choose another effort level.",
    );
    this.name = 'CodexPersistentUnavailableError';
  }
}

export function codexPersistentTurnGuard(
  admission: CodexPersistentAdmission | undefined,
  model: string | undefined,
): () => void {
  if (!admission || !model || admission.route.runtimeModel !== model) {
    throw new CodexPersistentUnavailableError();
  }
  const { generation } = admission;
  const route = { ...admission.route };
  return (): void => {
    const catalog =
      codexProviderHostPort().modelGatewayAndRouting.getCodexSpeedCatalogSnapshot();
    if (
      catalog.generation !== generation ||
      !supportsCodexPersistentEffort(catalog, route, Date.now())
    ) {
      throw new CodexPersistentUnavailableError();
    }
  };
}

export function codexLifecycleServiceTier(
  config: Pick<AgentModelConfig, 'speed' | 'fastMode'> | null | undefined,
): CodexServiceTier {
  const tier = codexServiceTierForModelConfig(config);
  return tier === 'ultrafast' ? 'default' : tier;
}

const UNCONFIRMED_ULTRAFAST_MESSAGE =
  "Couldn't confirm Ultra fast for this model. Try again, or choose Regular or Fast.";

export function assertCodexTurnSpeedAdmitted(
  config: Pick<AgentModelConfig, 'speed' | 'fastMode'> | null | undefined,
  ultrafastAdmitted: boolean,
): void {
  if (codexServiceTierForModelConfig(config) !== 'ultrafast') return;
  if (ultrafastAdmitted) return;
  throw new CodexSpeedUnsupportedError(
    'ultrafast',
    UNCONFIRMED_ULTRAFAST_MESSAGE,
  );
}

export function resolveAutoRoutingCodexSpeed(input: {
  requestModelConfig?: AgentModelConfig | null;
  requestCodexFastModeEnabled?: boolean | null;
  tab?: {
    providerType?: AgentProviderType | null;
    modelConfig?: AgentModelConfig | null;
    codexFastModeEnabled?: boolean | null;
    retainedCodexSpeed?: CodexSpeed | null;
  } | null;
  defaults?: Partial<Record<AgentProviderType, AgentModelConfig>> | null;
}): CodexSpeed {
  const tab = input.tab ?? undefined;
  const tabIsCodex = tab?.providerType === 'codex';
  return (
    readCodexSpeedRecord(
      input.requestModelConfig,
      input.requestCodexFastModeEnabled,
    ) ??
    (tabIsCodex
      ? readCodexSpeedRecord(tab?.modelConfig, tab?.codexFastModeEnabled)
      : (tab?.retainedCodexSpeed ?? undefined)) ??
    readCodexSpeedRecord(input.defaults?.codex) ??
    DEFAULT_CODEX_SPEED
  );
}

export function assertAutoRoutingCodexSpeed(speed: CodexSpeed): void {
  if (speed !== 'ultrafast') return;
  throw new CodexSpeedUnsupportedError(
    speed,
    describeCodexSpeedAvailability({
      speed,
      status: 'unavailable',
      reason: 'auto-model',
      generation: null,
    }) ??
      'Ultra fast needs a specific model. Choose a model that offers Ultra fast, or choose Regular or Fast.',
  );
}

export function codexSpeedGatewayForOrigin(
  origin: string | null | undefined,
): 'ai-credits' | 'org-gateway' {
  return origin === 'org-gateway' ? 'org-gateway' : 'ai-credits';
}

export interface CodexSpeedTurnFailure {
  codexErrorInfo?: unknown;
  message?: string;
}

export function reportCodexSpeedTurnFailure(
  admission: CodexSpeedAdmission | undefined,
  runtimeModel: string | null | undefined,
  failure: CodexSpeedTurnFailure,
): boolean {
  if (!admission || admission.speed !== 'ultrafast' || !runtimeModel) {
    return false;
  }
  return codexProviderHostPort().modelGatewayAndRouting.reportCodexSpeedRejection(
    {
      speed: admission.speed,
      runtimeModel,
      kind: classifyCodexSpeedRejection(failure),
      generation: admission.generation,
      routeProfile: admission.routeProfile,
    },
  );
}
