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
  /**
   * CAN-10602: every `gateway` blocker is a gateway model that an inspection
   * with the daemon's account could admit, so admission waits for it.
   */
  readonly accountGateway?: true;
}

/** A redirect or a transport proxy is not a self-contained vendor route. */
function hasEnvironmentRoute(
  environment: Readonly<Record<string, string>>,
): boolean {
  const proxyKeys = new Set([
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'ALL_PROXY',
    'AZURE_OPENAI_ENDPOINT',
  ]);
  // Credential values stay in the existing secret handoff; config roots are
  // independently projected by the start manifest. No other provider setting
  // may bypass those facts, including settings added by a future vendor SDK.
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

/**
 * Produces evidence only from the resolver's effective decision for every
 * static selection, never from a provider label or a successful inference.
 * The launch keeps these observations host-local; selection still requires
 * daemon revalidation and the product/native-auth qualification gates.
 */
export async function inspectNativePipelineLaunch(input: {
  readonly params: WorkerPipelineExecutionStartParams;
  readonly selections: readonly DaemonPipelineModelSelection[];
  readonly environment: Readonly<Record<string, string>>;
  readonly modelCatalog?: Readonly<Record<string, string | undefined>>;
  /**
   * The daemon holds the Cloud account (CAN-6997): organization policy and
   * AI Credits chosen for every attempt become evidence the daemon re-checks,
   * instead of blockers. Off until account authority is active.
   */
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
  // Only an account gateway route refused for want of the daemon's account
  // waits for it; any other `gateway` blocker no account removes.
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
    // Other bundled model actions can make helper/side-model calls. They do
    // not inherit evidence for only their declared primary model.
    // Historical sessions can reload Mods and configuration outside this
    // launch's manifest. In-run resume provenance is not implemented yet.
    if (
      selection.action !== 'agent-prompt' ||
      selection.step.with?.session_id !== undefined
    ) {
      blockers.add('dynamic-selection');
      continue;
    }
    // The setup producer separately proves and leases any Agent alias. Route
    // evidence alone never admits an alias or its resources.
    const resolved =
      selection.model === null
        ? undefined
        : resolveNativePipelineModel(selection.model, catalog);
    if (isOllamaModel(selection.model)) {
      blockers.add('ollama');
      continue;
    }
    // CAN-10602: an AI gateway model the daemon can route after quit.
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
        true,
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
        // The gateway key is daemon-held; the child gets a broker route.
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
      true,
    );
    if (decision.kind === 'app-dependent') {
      if (decision.reason === 'gateway') otherGatewayRefused = true;
      blockers.add(decision.reason);
      continue;
    }
    // Only a gateway model's inspection answers a gateway route (above).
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
      // The account credential is daemon-held; the child gets a broker route.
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
  // The daemon admits AI Credits and a gateway only apart, as the app routes.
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
    // This names an observation, not a promise that configuration is forever
    // current. The daemon must supply the epoch validator before using it.
    configurationEpoch: createHash('sha256')
      .update(
        JSON.stringify({
          observation: randomUUID(),
          routes,
        }),
      )
      .digest('hex'),
    policy: governed ? 'required' : 'account-independent-personal',
    // Custody provisioning proves the target understands managed evidence.
    // Keep the original strict v1 shape for native launches on older daemons.
    // A gateway route was judged under this scope, managed or not (CAN-10602);
    // the daemon's own default is the wider union.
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

/**
 * The launch's route inspection, again with the daemon's account (CAN-6997)
 * only when that account could remove every blocker: policy and AI Credits,
 * and a gateway blocker only for an account gateway route (CAN-10602). A
 * device-only gateway run never waits for the account.
 */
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
