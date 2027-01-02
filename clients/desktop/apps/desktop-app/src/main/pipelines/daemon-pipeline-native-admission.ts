import { createHash, randomUUID } from 'node:crypto';
import {
  WorkerPipelineNativeRouteEvidenceSchema,
  resolveGatewayPipelineModel,
  resolveNativePipelineModel,
  pipelineModelCatalogIdentity,
  type WorkerPipelineExecutionStartParams,
  type WorkerPipelineNativeRouteEvidence,
} from '@canopy/protocol/canopy-core';
import type { DaemonPipelineModelSelection } from '@canopy/execution-engine/node/pipelines/daemon-eligibility';
import { freshPinModelRegistrySnapshot } from '../models/fresh-pin-harness';
import { isOllamaModel } from '@canopy/execution-engine/model-catalog';
import { isForbiddenCodexSpawnEnvironmentKey } from '@canopy/execution-engine/node/codex-runtime/profile';
import {
  getCachedClaudeAuthStatusObserved,
  getCachedCodexAuthStatusObserved,
} from '../auth/provider-auth-state';
import { settleModelPolicyMarkerWrites } from '../lib/model-policy-state';
import { settleModelGatewayMarkerWrites } from '../lib/model-gateway-state';
import {
  inspectPipelineNativeRouting,
  resolveRoutingOverrideAttribution,
  type AiCreditsAttribution,
} from '../agents/ai-credits-routing';
import { BRAND } from '@canopy/brand/current';
import { PIPELINE_GATEWAY_SURVIVAL } from '../lib/pipeline-gateway-survival';
import { resolveEnforcementOwner } from '../agents/work-owner';

export type NativePipelineRouteBlocker =
  | 'policy'
  | 'gateway'
  | 'account-proxy'
  | 'ai-credits'
  | 'ai-credits-on-quota'
  | 'environment-route'
  | 'native-auth-unknown'
  | 'dynamic-selection'
  | 'unsupported-route'
  | 'ollama'
  | 'network-proxy'
  | 'unknown';

export interface NativePipelineRouteInspection {
  readonly evidence?: WorkerPipelineNativeRouteEvidence;
  readonly blockers: readonly NativePipelineRouteBlocker[];
  readonly accountGateway?: true;
}

function hasEnvironmentRoute(
  environment: Readonly<Record<string, string>>,
): boolean {
  const proxyKeys = new Set([
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'ALL_PROXY',
    'AZURE_OPENAI_ENDPOINT',
  ]);
  const classifiedKeys = new Set([
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_AUTH_TOKEN',
    'OPENAI_API_KEY',
    'CLAUDE_CONFIG_DIR',
  ]);
  return Object.entries(environment).some(([key, value]) => {
    if (!value.trim()) return false;
    const name = key.toUpperCase();
    return (
      proxyKeys.has(name) ||
      (['CLAUDE_CODE_', 'ANTHROPIC_', 'CODEX_', 'OPENAI_'].some((prefix) =>
        name.startsWith(prefix),
      ) &&
        !classifiedKeys.has(name) &&
        !isForbiddenCodexSpawnEnvironmentKey(name))
    );
  });
}

export async function inspectNativePipelineLaunch(input: {
  readonly params: WorkerPipelineExecutionStartParams;
  readonly selections: readonly DaemonPipelineModelSelection[];
  readonly environment: Readonly<Record<string, string>>;
  readonly modelCatalog?: Readonly<Record<string, string | undefined>>;
  readonly managedAccount?: boolean;
  readonly expectedAccountIdentity?: string;
}): Promise<NativePipelineRouteInspection> {
  const { params, selections, environment } = input;
  const managed = input.managedAccount === true;
  const policyScope = resolveEnforcementOwner({ kind: 'personal' })
    ? 'owner'
    : 'union';
  const catalog =
    input.modelCatalog ?? freshPinModelRegistrySnapshot('pipeline-admission');
  const blockers = new Set<NativePipelineRouteBlocker>();
  const routes: WorkerPipelineNativeRouteEvidence['routes'] = [];
  let governed = params.owner !== 'personal';
  let accountGatewayRefused = false;
  let otherGatewayRefused = false;
  if (governed && !managed) blockers.add('policy');
  if (hasEnvironmentRoute(environment)) blockers.add('environment-route');
  if (
    Object.entries(environment).some(
      ([key, value]) => /^(?:https?|all)_proxy$/i.test(key) && value.trim(),
    )
  )
    blockers.add('network-proxy');
  if (selections.length === 0 || selections.length > 256)
    blockers.add('dynamic-selection');
  for (const selection of selections) {
    if (
      selection.action !== 'agent-prompt' ||
      selection.step.with?.session_id !== undefined
    ) {
      blockers.add('dynamic-selection');
      continue;
    }
    const resolved =
      selection.model === null
        ? undefined
        : resolveNativePipelineModel(selection.model, catalog);
    if (isOllamaModel(selection.model)) {
      blockers.add('ollama');
      continue;
    }
    const gateway =
      PIPELINE_GATEWAY_SURVIVAL && !resolved && selection.model !== null
        ? resolveGatewayPipelineModel(selection.model, catalog)
        : undefined;
    if (gateway && selection.model !== null) {
      const decision = await inspectPipelineNativeRouting(
        gateway.requestModel,
        selection.harness,
        {
          environmentRuntime: 'pipeline',
          ...(params.workspaceId !== null && {
            workspaceId: params.workspaceId,
          }),
          ...(params.worktreeId !== null && { worktreeId: params.worktreeId }),
          executionContext: params.owner,
        },
        managed,
      );
      if (decision.kind === 'app-dependent') {
        if (decision.accountGateway) accountGatewayRefused = true;
        else if (decision.reason === 'gateway') otherGatewayRefused = true;
        blockers.add(decision.reason);
        continue;
      }
      if (
        decision.kind !== 'gateway' ||
        decision.runtimeModel !== gateway.runtimeModel ||
        decision.organizationId !== gateway.organizationId
      ) {
        otherGatewayRefused = true;
        blockers.add('gateway');
        continue;
      }
      if (decision.governed) governed = true;
      routes.push({
        selection: selection.model,
        requestModel: gateway.requestModel,
        runtimeModel: gateway.runtimeModel,
        harness: selection.harness,
        source: 'ai-gateway',
        effectiveRoute: 'gateway',
        authentication: 'vendor-profile',
        gateway: {
          variant: decision.variant,
          organizationId: decision.organizationId,
          ...(decision.gatewayId !== undefined && {
            gatewayId: decision.gatewayId,
          }),
        },
      });
      continue;
    }
    if (!resolved || resolved.harness !== selection.harness) {
      blockers.add('unsupported-route');
      continue;
    }
    const decision = await inspectPipelineNativeRouting(
      resolved.requestModel,
      selection.harness,
      {
        environmentRuntime: 'pipeline',
        ...(params.workspaceId !== null && { workspaceId: params.workspaceId }),
        ...(params.worktreeId !== null && { worktreeId: params.worktreeId }),
        executionContext: params.owner,
      },
      managed,
    );
    if (decision.kind === 'app-dependent') {
      if (decision.reason === 'gateway') otherGatewayRefused = true;
      blockers.add(decision.reason);
      continue;
    }
    if (decision.kind === 'gateway') {
      otherGatewayRefused = true;
      blockers.add('gateway');
      continue;
    }
    if (decision.governed) governed = true;
    if (decision.kind === 'ai-credits') {
      if (selection.model === null) {
        blockers.add('dynamic-selection');
        continue;
      }
      routes.push({
        ...resolved,
        runtimeModel: decision.runtimeModel,
        source: 'ai-gateway',
        effectiveRoute: 'ai-credits',
        authentication: 'vendor-profile',
      });
      continue;
    }
    const credential =
      selection.harness === 'claude'
        ? environment.ANTHROPIC_API_KEY || environment.ANTHROPIC_AUTH_TOKEN
        : environment.OPENAI_API_KEY;
    if (!credential) {
      const status =
        selection.harness === 'claude'
          ? await getCachedClaudeAuthStatusObserved('pipeline-native-admission')
          : await getCachedCodexAuthStatusObserved('pipeline-native-admission');
      if (
        status.probeFailed ||
        !status.authenticated ||
        (status.accountKind !== 'subscription' &&
          status.accountKind !== 'api_key')
      ) {
        blockers.add('native-auth-unknown');
        continue;
      }
    }
    if (selection.model === null) {
      blockers.add('dynamic-selection');
      continue;
    }
    routes.push({
      ...resolved,
      effectiveRoute: 'native',
      authentication: credential ? 'explicit-environment' : 'vendor-profile',
    });
  }
  await Promise.all([
    settleModelPolicyMarkerWrites(),
    settleModelGatewayMarkerWrites(),
  ]);
  if (
    (resolveEnforcementOwner({ kind: 'personal' }) ? 'owner' : 'union') !==
    policyScope
  )
    blockers.add('policy');
  const hasCredits = routes.some(
    (route) => route.effectiveRoute === 'ai-credits',
  );
  const hasGateway = routes.some((route) => route.effectiveRoute === 'gateway');
  if (hasCredits && hasGateway) {
    otherGatewayRefused = true;
    blockers.add('gateway');
  }
  if (blockers.size > 0)
    return {
      blockers: [...blockers],
      ...(accountGatewayRefused &&
        !otherGatewayRefused && { accountGateway: true }),
    };
  const attribution: AiCreditsAttribution | undefined =
    managed && hasCredits
      ? await resolveRoutingOverrideAttribution({
          environmentRuntime: 'pipeline',
          ...(params.workspaceId !== null && {
            workspaceId: params.workspaceId,
          }),
          ...(params.worktreeId !== null && { worktreeId: params.worktreeId }),
          executionContext: params.owner,
        }).catch(() => ({}))
      : undefined;
  const evidence = WorkerPipelineNativeRouteEvidenceSchema.safeParse({
    version: 1,
    catalogFingerprint: createHash('sha256')
      .update(pipelineModelCatalogIdentity(catalog))
      .digest('hex'),
    identity: {
      executionId: params.executionId,
      owner: params.owner,
      runScope: params.runScope,
      workspaceId: params.workspaceId,
      worktreeId: params.worktreeId,
    },
    configurationEpoch: createHash('sha256')
      .update(
        JSON.stringify({
          observation: randomUUID(),
          routes,
        }),
      )
      .digest('hex'),
    policy: governed ? 'required' : 'account-independent-personal',
    ...((managed || hasGateway) && { policyScope }),
    ...(managed && { expectedAccountIdentity: input.expectedAccountIdentity }),
    ...(attribution && {
      aiCreditsAttribution: {
        ...(attribution.workspaceName && {
          workspaceName: attribution.workspaceName,
        }),
        ...(attribution.worktreeName && {
          worktreeName: attribution.worktreeName,
        }),
        ...(attribution.organizationProjectId && {
          organizationProjectId: attribution.organizationProjectId,
        }),
        providerName: `${BRAND.displayName} AI Credits`,
      },
    }),
    gateway: hasGateway ? 'required' : 'absent',
    accountProxy: 'absent',
    aiCredits: routes.some((route) => route.effectiveRoute === 'ai-credits')
      ? 'required'
      : 'absent',
    futureSelections: 'closed',
    routes,
  });
  return evidence.success
    ? { evidence: evidence.data, blockers: [] }
    : { blockers: ['unknown'] };
}

export async function inspectNativePipelineLaunchForAccount(
  input: Omit<
    Parameters<typeof inspectNativePipelineLaunch>[0],
    'managedAccount' | 'expectedAccountIdentity'
  >,
  admissionIdentity: () => Promise<string | undefined>,
): Promise<NativePipelineRouteInspection> {
  const independent = await inspectNativePipelineLaunch(input);
  if (
    independent.blockers.length === 0 ||
    independent.blockers.some(
      (blocker) =>
        blocker !== 'policy' &&
        blocker !== 'ai-credits' &&
        (blocker !== 'gateway' || independent.accountGateway !== true),
    )
  )
    return independent;
  const accountIdentity = await admissionIdentity();
  if (accountIdentity === undefined) return independent;
  return inspectNativePipelineLaunch({
    ...input,
    managedAccount: true,
    expectedAccountIdentity: accountIdentity,
  });
}
