import { normalizeModelGatewayBaseUrl } from '@canopy/protocol/canopy-server';
import { PipelineCreditsRefusalError } from '@canopy/execution-engine/pipelines/credits-refusal';
import {
  MODEL_LIBRARY_PROTOCOL_HEADER,
  MODEL_LIBRARY_PROTOCOL_VERSION,
} from '@canopy/protocol/models';
// AI Credits fallback routing helpers (CAN-838, B1a).
//
// Consumes the environment-neutral `@canopy/protocol/llm-gateway` model→harness
// registry and turns a selected model id + the user's cloud account into the
// per-session provider config (env + Codex `-c` args) that points a live Claude
// or Codex session at the apps/web LLM proxy. Routing is always session/tab
// scoped — these helpers build config on demand at session spawn and never
// mutate global process state.

import {
  AI_CREDITS_ATTRIBUTION_WORKSPACE_HEADER,
  AI_CREDITS_ATTRIBUTION_WORKTREE_HEADER,
  AI_CREDITS_ORG_PROJECT_HEADER,
  AI_CREDITS_WORK_OWNER_HEADER,
  type GatewayModelEntry,
  type WorkOwner,
} from '@canopy/protocol/llm-gateway';
import { serializeWorkspaceContext } from '@canopy/protocol/workspace-context';
import { BRAND } from '@canopy/brand/current';
import type { AiGatewayHarness } from '@canopy/protocol/ai-gateway-models';
// Re-export the browser-safe alias bridge so existing call sites keep importing
// it from this module. The canonical implementation now lives in shared code so
// the renderer picker can consume it too (behavior unchanged). Also imported
// locally below for the generic routing-override resolver.
import {
  isUnavailableModelSelection,
  resolveGatewayModelEntry,
  resolveOwnerGatewayModelId,
} from '@canopy/execution-engine/lib/gateway-model-availability';
export {
  isRemovedGatewayOnlyModel,
  resolveGatewayModelEntry,
} from '@canopy/execution-engine/lib/gateway-model-availability';
import type {
  AgentProviderType,
  AiCreditsRoutingMode,
  AiCreditsRoutingState,
  AiCreditsRoutingStatusEventData,
  AiCreditsNoBillingSourceEventData,
  AiCreditsUsageLimitEventData,
  ModelHarness,
} from '@canopy/desktop-shared/types';
import {
  AI_CREDITS_ROUTING_STATUS_EVENT_TYPE,
  AI_CREDITS_NO_BILLING_SOURCE_EVENT_TYPE,
  AI_CREDITS_USAGE_LIMIT_EVENT_TYPE,
  buildAiCreditsRequiredError,
  DEFAULT_CLAUDE_MODEL,
  DEFAULT_CODEX_MODEL,
  DEFAULT_CREDITS_CODEX_MODEL,
  getGatewayModelEntries,
  resolveModelAlias,
} from '@canopy/desktop-shared/types';
import type { CodexConfig } from '@canopy/execution-engine/lib/codex-model-config';
import { isGuestAccount } from '@canopy/desktop-shared/lib/guest-account';
import { aiCreditsOutrankAccountProxy } from '@canopy/desktop-shared/lib/account-proxy';
import { hasUserSuppliedProviderCredential } from './user-supplied-credential';
import { HelperNoBillingSourceError } from '@canopy/desktop-shared/node/agent/helper-no-billing-source';
import { getCanopyCloudBaseUrl } from '../canopy-cloud/config';
import {
  isCanopyCloudAccountReadDegraded,
  loadCanopyCloudAccount,
  subscribeCanopyCloudAccountChanges,
} from '../lib/canopy-cloud-account-store';
import {
  readPreferencesFile,
  readPreferencesFileDetailed,
} from '../lib/preferences-store';
import { loadNativeAiCreditsAvailability } from '../ipc/settings';
import { readWorkspaceIndexEntry } from '../lib/sidebar-items';
import {
  readWorkspaceOwnership,
  readWorkspaceWorktrees,
} from '../lib/workspace-persistence';
import { isProviderNativelyAuthenticatedForRouting } from '../auth/provider-auth-state';
import { registerAiCreditsRoutingModeCommitApplier } from '../account-proxy/preference-commits';
import { isProviderQuotaReached } from './ai-credits-quota-state';
import {
  billedProviderFor,
  effectiveTabAiCreditsRouting,
} from './effective-ai-credits-routing';
import { getCodexGatewayProxyService } from '@canopy/core-runtime/node/agent/providers/codex';
import { createHash, randomUUID } from 'node:crypto';
import {
  loadModelGatewayCredential,
  markModelGatewayCredentialRejected,
} from '../lib/model-gateway-credential-store';
import { MODEL_GATEWAY_OWNED_CUSTODY } from '../lib/model-gateway-owned-custody';
import { PIPELINE_GATEWAY_SURVIVAL } from '../lib/pipeline-gateway-survival';
import {
  createModelGatewayLeaseLedger,
  leaseModelGatewayCredential,
  rejectLeasedModelGatewayCredential,
} from '../canopy-runtime/model-gateway-custody-callers';
import {
  checkModelGatewayRoute,
  getModelGatewayRequirementForOwner,
  readLocalModelGatewayProjection,
  readLocalModelGatewayProjectionStatus,
} from '../lib/model-gateway-state';
import { readModelGatewayDeviceOptOutsForRouting } from '../lib/model-gateway-device-use';
import {
  isModelBlockedByCurrentPolicy,
  readModelPolicyDecision,
  readOrgModelPolicyActivityForStoredAccount,
  isStoredModelPolicyReadDegraded,
} from '../lib/model-policy-state';
import { effectivePersonalModelGateway } from '@canopy/desktop-shared/lib/org-model-gateway';
import { getMockLlmOrigin } from '../lib/e2e-mock-control-plane';
import { agentHostHooks } from '@canopy/core-runtime/node/agent/host-hooks';
import { logMainProcessError } from '../lib/main-process-logging';
import {
  resolveBackgroundWorkOwner,
  resolveInvocationWorkOwner,
  resolveNavigationWorkOwner,
  resolveSessionWorkOwner,
  type WorkOwnerSession,
} from './work-owner';
import {
  CLAUDE_BROKER_ALLOWED_PATHS,
  CLAUDE_BROKER_ALLOWED_QUERIES,
  CLAUDE_BROKER_FORWARD_HEADERS,
  CODEX_BROKER_ALLOWED_PATHS,
  LOOPBACK_BROKER_AUTH_TOKEN,
} from '@canopy/desktop-shared/node/agent/gateway-broker-routes';
import { buildAiCreditsProxyBaseUrl } from '@canopy/core-runtime/node/model-broker/broker-routes';
import type { GatewayInferenceAdapter } from '@canopy/core-runtime/node/model-broker/gateway-proxy';
import { gatewayInferenceAdapter } from '@canopy/protocol/model-gateway/presets';
import { ibmBobDesktopUserAgent } from '../lib/ibm-bob-client';
import {
  accountProxyChatUsesNativeSignIn,
  prepareAccountProxyChatRoutes,
} from '../account-proxy/chat-pins-lazy';
import {
  resolveAccountProxySessionRoute,
  previewAccountProxySessionRoute,
} from '../account-proxy/routing';

export type PipelineNativeRoutingInspection =
  /** `governed`: organization policy applies; only a managed inspection says so. */
  | { readonly kind: 'native'; readonly governed?: true }
  /** Managed inspection only: every attempt of this selection uses AI Credits. */
  | {
      readonly kind: 'ai-credits';
      readonly runtimeModel: string;
      readonly governed?: true;
    }
  /**
   * CAN-10602, only while `PIPELINE_GATEWAY_SURVIVAL` is on: every attempt
   * of this selection routes to this organization's or Personal AI gateway,
   * which the daemon can serve. `account` needs a managed inspection.
   */
  | {
      readonly kind: 'gateway';
      /** The gateway's slug, as the route forwards it. */
      readonly runtimeModel: string;
      readonly variant: 'account' | 'device';
      readonly organizationId: string;
      readonly gatewayId?: string;
      readonly governed?: true;
    }
  | {
      readonly kind: 'app-dependent';
      readonly reason:
        | 'policy'
        | 'gateway'
        | 'account-proxy'
        | 'ai-credits'
        | 'ai-credits-on-quota'
        | 'unknown';
      /**
       * CAN-10602: an account gateway model, refused only because this
       * inspection lacks the daemon's account; a managed one may admit it.
       */
      readonly accountGateway?: true;
    };

interface RoutingInspector {
  readonly report: (decision: PipelineNativeRoutingInspection) => void;
  /**
   * The daemon holds the account (CAN-6997): an organization policy the
   * daemon re-checks, and AI Credits the user chose for every attempt, are
   * route facts rather than app dependencies.
   */
  readonly managed: boolean;
}

/**
 * Uses the effective resolver's decision path without registering a broker or
 * acquiring a credential. Null overrides alone are not positive evidence: an
 * unavailable paid route and an indeterminate auth probe also return null.
 */
export async function inspectPipelineNativeRouting(
  model: string | undefined,
  provider: 'claude' | 'codex',
  options: ResolveAiCreditsRoutingOverrideOptions,
  managed = false,
  // Admission alone needs this local distinction to skip custody waits.
  distinguishQuotaDependency = false,
): Promise<PipelineNativeRoutingInspection> {
  let decision: PipelineNativeRoutingInspection = {
    kind: 'app-dependent',
    reason: 'unknown',
  };
  try {
    await resolveRoutingOverride(
      model,
      provider,
      undefined,
      undefined,
      options,
      {
        managed,
        report: (value): void => {
          decision =
            !distinguishQuotaDependency &&
            value.kind === 'app-dependent' &&
            value.reason === 'ai-credits-on-quota'
              ? { kind: 'app-dependent', reason: 'ai-credits' }
              : value;
        },
      },
    );
  } catch {
    return { kind: 'app-dependent', reason: 'unknown' };
  }
  return decision;
}

/**
 * CAN-10602: the gateway a pipeline admission records for a gateway model:
 * this computer's while the account names no Personal organization and the
 * model is the device gateway's, else the account's, which only a managed
 * inspection (the daemon holds the account) records: `needs-account` without
 * one. No URL, key or version.
 */
async function inspectGatewayRoute(
  entry: GatewayModelEntry,
  managed: boolean,
): Promise<
  | Extract<PipelineNativeRoutingInspection, { kind: 'gateway' }>
  | 'needs-account'
  | undefined
> {
  const organizationId = entry.organizationId?.toLowerCase();
  if (!organizationId || !entry.baseUrl) return undefined;
  const account = await loadCanopyCloudAccount();
  const local = account?.personalOrganizationId
    ? null
    : await readLocalModelGatewayProjection();
  const variant =
    local?.organizationId.toLowerCase() === organizationId
      ? 'device'
      : 'account';
  if (variant === 'account' && !managed) return 'needs-account';
  return {
    kind: 'gateway',
    runtimeModel: entry.gatewayId,
    variant,
    organizationId,
    ...(entry.aiGatewayId ? { gatewayId: entry.aiGatewayId } : {}),
  };
}

/** Stable Codex provider id used for the AI Credits gateway provider block. */
export const AI_CREDITS_CODEX_PROVIDER_ID = 'canopy_ai_credits';
export const ORG_GATEWAY_CODEX_PROVIDER_ID = 'canopy_org_gateway';

/**
 * Resolved cloud context needed to both gate the in-chat fallback prompt
 * (credits eligible) and build the per-session proxy config.
 */
export interface AiCreditsRoutingContext {
  /** Canopy secret key (`csk_…`) used as the gateway bearer token. */
  cskToken: string;
  /** Stable, non-secret identity of the account that owns the token. */
  accountIdentity: string;
  /** Resolved cloud account email, when known. */
  email: string | null;
  /** True iff the account currently has a usable AI-credit balance. */
  creditsEligible: boolean;
  /** False when the availability loader returned fallback defaults. */
  creditsEligibilityKnown: boolean;
  /** Cloud base URL the proxy routes are appended to. */
  cloudBaseUrl: string;
  /**
   * True iff the token is a guest device credential. The proxy limits a guest
   * to the guest model allowlist, so the Claude route pins its side models.
   */
  guestPrincipal: boolean;
}

/** Codex provider config: env vars plus the validated `-c` override args. */
export interface CodexProxyConfig {
  env: Record<string, never>;
  /** `key=value` overrides applied via repeated `-c` app-server flags. */
  configOverrides: Record<string, string>;
  /** Gateway slug used as the Codex model id. */
  model: string;
}

/**
 * Workspace/worktree the routed session belongs to. Attached to proxy requests
 * (via provider custom headers) so the LLM proxy can label the AI-credit ledger
 * "AI usage" activity line with where the spend came from. Both optional — a
 * surface with no real workspace/worktree (e.g. App Advisor) or an unavailable
 * name simply omits it, and the ledger falls back to the plain "AI usage".
 *
 * `workOwner` is the owner bound when the work started (CAN-3456). Unlike the
 * display names it is sent on every routed surface, App Advisor included;
 * absent only when owner authority could not be read.
 */
export interface AiCreditsAttribution {
  workspaceName?: string;
  worktreeName?: string;
  workOwner?: WorkOwner;
  organizationProjectId?: string;
}

/**
 * `encodeURIComponent`-encoded [header, value] pairs for the present attribution
 * fields — encoding keeps the value ASCII-safe for a provider custom header; the
 * proxy decodes + sanitizes it. The current client protocol claim is always
 * included for the same compatibility context as native entitlements.
 */
export function attributionHeaderPairs(
  attribution: AiCreditsAttribution | undefined,
): Array<[string, string]> {
  const pairs: Array<[string, string]> = [
    [MODEL_LIBRARY_PROTOCOL_HEADER, String(MODEL_LIBRARY_PROTOCOL_VERSION)],
  ];
  if (!attribution) return pairs;
  if (attribution.workspaceName) {
    pairs.push([
      AI_CREDITS_ATTRIBUTION_WORKSPACE_HEADER,
      encodeURIComponent(attribution.workspaceName),
    ]);
  }
  if (attribution.worktreeName) {
    pairs.push([
      AI_CREDITS_ATTRIBUTION_WORKTREE_HEADER,
      encodeURIComponent(attribution.worktreeName),
    ]);
  }
  if (attribution.workOwner) {
    // `personal` / `org:<uuid>` is already ASCII-safe and is parsed verbatim
    // by the proxy, so it is deliberately not percent-encoded.
    pairs.push([
      AI_CREDITS_WORK_OWNER_HEADER,
      serializeWorkspaceContext(attribution.workOwner),
    ]);
  }
  if (attribution.organizationProjectId) {
    pairs.push([
      AI_CREDITS_ORG_PROJECT_HEADER,
      attribution.organizationProjectId,
    ]);
  }
  return pairs;
}

/**
 * Resolve the workspace name + worktree branch name for a routed session, for
 * ledger attribution. Best-effort and failure-safe: any read failure or missing
 * entry yields an empty/partial result — attribution is decorative and must
 * never fail a spawn. It is a blocking read (the caller awaits it before
 * building the proxy env), but the two lookups are parallelized and run on the
 * cold session-spawn path, so the added latency is acceptable. Read from the
 * persisted workspace index + worktree list.
 */
export async function resolveAiCreditsAttribution(
  projectId: string,
  worktreeId: string,
): Promise<AiCreditsAttribution> {
  const [indexEntry, worktrees, ownership] = await Promise.all([
    readWorkspaceIndexEntry(projectId).catch(() => null),
    readWorkspaceWorktrees(projectId).catch(() => []),
    readWorkspaceOwnership(projectId).catch(() => null),
  ]);
  const worktree = worktrees.find((entry) => entry.uuid === worktreeId);
  return {
    ...(indexEntry?.name ? { workspaceName: indexEntry.name } : {}),
    ...(worktree?.branchName ? { worktreeName: worktree.branchName } : {}),
    ...(ownership?.authority === 'ok' && ownership.owner
      ? { organizationProjectId: ownership.owner.projectId }
      : {}),
  };
}

/**
 * {@link resolveAiCreditsAttribution} plus the owner bound to the chat session
 * (see `captureSessionWorkOwner`), for interactive sessions.
 */
export async function resolveSessionAiCreditsAttribution(
  session: WorkOwnerSession,
): Promise<AiCreditsAttribution> {
  const [names, workOwner] = await Promise.all([
    resolveAiCreditsAttribution(session.projectId, session.worktreeId),
    resolveSessionWorkOwner(session),
  ]);
  return { ...names, ...(workOwner ? { workOwner } : {}) };
}

/**
 * Build the proxy base URL from the recommended local harness.
 */
export function buildProxyBaseUrl(
  cloudBaseUrl: string,
  harness: AiGatewayHarness,
): string {
  return buildAiCreditsProxyBaseUrl(cloudBaseUrl, harness);
}

/**
 * The broker adapter an organization or Personal gateway needs, keyed on its
 * configured URL and saved kind (never the e2e mock origin a request may go
 * to instead).
 */
export function orgGatewayInferenceAdapterOption(
  entry: Pick<GatewayModelEntry, 'baseUrl' | 'gatewayKind'>,
): { inferenceAdapter?: GatewayInferenceAdapter } {
  return gatewayInferenceAdapter(entry.baseUrl, entry.gatewayKind) === 'ibm-bob'
    ? {
        inferenceAdapter: {
          kind: 'ibm-bob',
          userAgent: ibmBobDesktopUserAgent(),
        },
      }
    : {};
}

/** Codex appends `/responses`, while an organization configures its gateway root. */
export function buildOrgGatewayCodexBaseUrl(baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, '')}/v1`;
}

// The user-supplied-credential probe lives in its own leaf module so surfaces
// that must NOT import this one (the settings IPC handlers, which this module
// imports from) can consume it without closing an import cycle. Re-exported
// here because every existing caller — and every test mock — imports it from
// this module.
export { hasUserSuppliedProviderCredential };

/** Principal facts that change the Claude proxy env. */
export interface ClaudeProxyEnvOptions {
  /** The routed token is a guest credential (see `AiCreditsRoutingContext`). */
  guestPrincipal?: boolean;
}

/**
 * Claude Code variables that pick the model for aliases (`haiku`, `sonnet`,
 * `opus`), background work (titles, summaries, WebFetch) and subagents.
 */
const CLAUDE_SIDE_MODEL_ENV_NAMES = [
  'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL',
  'ANTHROPIC_SMALL_FAST_MODEL',
  'CLAUDE_CODE_SUBAGENT_MODEL',
] as const;

/**
 * Claude harness proxy env. Points the Claude binary at the gateway and swaps
 * its bearer for the Canopy secret key. `ANTHROPIC_API_KEY` is blanked so the
 * SDK uses `ANTHROPIC_AUTH_TOKEN` instead of a stored key.
 */
export function buildClaudeProxyEnv(
  entry: GatewayModelEntry,
  cskToken: string,
  cloudBaseUrl: string,
  attribution?: AiCreditsAttribution,
  options?: ClaudeProxyEnvOptions,
): Record<string, string> {
  return buildClaudeProxyEnvForBaseUrl(
    entry,
    cskToken,
    buildProxyBaseUrl(cloudBaseUrl, 'claude'),
    attribution,
    options,
  );
}

export function buildClaudeProxyEnvForBaseUrl(
  entry: GatewayModelEntry,
  authToken: string,
  proxyBaseUrl: string,
  attribution?: AiCreditsAttribution,
  options?: ClaudeProxyEnvOptions,
): Record<string, string> {
  const env: Record<string, string> = {
    ANTHROPIC_BASE_URL: proxyBaseUrl,
    ANTHROPIC_AUTH_TOKEN: authToken,
    ANTHROPIC_API_KEY: '',
    // The gateway rejects the CLI's inline `tool_definition` blocks with a
    // `messages.N.content: Invalid input` the CLI cannot recognize, so it never
    // falls back and every later turn of the chat fails (CAN-4647). Deferred
    // tools are then announced by reference, which the gateway accepts.
    CLAUDE_CODE_INLINE_TOOLS: 'false',
  };
  if (options?.guestPrincipal === true) {
    // The proxy's guest gate checks each request body's raw `model` against
    // the guest allowlist. Claude Code sends side requests (aliases, titles,
    // summaries, WebFetch, subagents) on its built-in ids, which the gate
    // refuses mid-turn, so pin them all to the session's own gateway model.
    for (const name of CLAUDE_SIDE_MODEL_ENV_NAMES) {
      env[name] = entry.gatewayId;
    }
    // Without this, an agent whose frontmatter names a full model id still
    // sends that id instead of `CLAUDE_CODE_SUBAGENT_MODEL`. Like the names
    // above, it is read by the bundled Claude Code CLI, not by this repo.
    env.CLAUDE_CODE_SUBAGENT_MODEL_FORCE = '1';
  }
  if (!entry.gatewayId.startsWith('anthropic/')) {
    env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS = '1';
  }
  if (
    entry.origin === 'org-gateway' &&
    entry.promptCachePassthrough === false
  ) {
    env.DISABLE_PROMPT_CACHING = '1';
  }
  const attributionHeaders = attributionHeaderPairs(attribution);
  if (attributionHeaders.length > 0) {
    // Claude Code sends ANTHROPIC_CUSTOM_HEADERS (newline-separated
    // `Name: Value`) on every request to ANTHROPIC_BASE_URL (our proxy), which
    // reads them for ledger attribution and strips them before forwarding.
    env.ANTHROPIC_CUSTOM_HEADERS = attributionHeaders
      .map(([name, value]) => `${name}: ${value}`)
      .join('\n');
  }
  return env;
}

/**
 * Claude Code's side requests (the haiku/sonnet/opus aliases, the small-fast
 * model, subagents, WebFetch, compaction) name built-in model ids, which an
 * organization or Personal gateway doesn't serve: they fail mid-turn. This
 * applies to every gateway route, enforced organization gateways included,
 * since they hit the same failure. Map each alias to the same gateway's
 * model of that tier, falling back to the session's own model. Subagents are
 * not pinned (unlike the guest route): an alias resolves through this
 * mapping and an unnamed subagent inherits the session model, so a Haiku
 * subagent stays on Haiku instead of running on the session's Opus. An agent
 * whose frontmatter names a full built-in id is the one case left unmapped.
 */
function orgGatewayClaudeSideModelEnv(
  entry: GatewayModelEntry,
): Record<string, string> {
  // Model policy applies to side requests too: a blocked sibling never
  // stands in for a tier.
  const siblings = getGatewayModelEntries().filter(
    (candidate) =>
      candidate.origin === 'org-gateway' &&
      candidate.organizationId === entry.organizationId &&
      // The same gateway only: a Bob chat never borrows a LiteLLM helper.
      candidate.aiGatewayId === entry.aiGatewayId &&
      candidate.recommendedHarness === 'claude' &&
      !isModelBlockedByCurrentPolicy(candidate.modelId),
  );
  // The tier as a whole id segment (`anthropic/claude-haiku-5.5`), never a
  // substring of another word, and its newest version: `claude-opus-5.5`
  // before `claude-opus-4.7`.
  const isTier = (gatewayId: string, name: string): boolean =>
    new RegExp(`(^|[/._-])${name}([/._-]|$)`).test(gatewayId.toLowerCase());
  const tier = (name: 'haiku' | 'sonnet' | 'opus'): string =>
    isTier(entry.gatewayId, name)
      ? entry.gatewayId
      : (siblings
          .map((candidate) => candidate.gatewayId)
          .filter((gatewayId) => isTier(gatewayId, name))
          .sort((left, right) =>
            right.localeCompare(left, undefined, { numeric: true }),
          )[0] ?? entry.gatewayId);
  const haiku = tier('haiku');
  return {
    ANTHROPIC_DEFAULT_HAIKU_MODEL: haiku,
    ANTHROPIC_DEFAULT_SONNET_MODEL: tier('sonnet'),
    ANTHROPIC_DEFAULT_OPUS_MODEL: tier('opus'),
    ANTHROPIC_SMALL_FAST_MODEL: haiku,
  };
}

/**
 * Register a parent-owned Claude route for an organization gateway. The child
 * receives only the loopback broker token, while each HTTP request reloads the
 * current credential and binds any rejection to that credential generation.
 */
export async function buildBrokeredOrgGatewayClaudeEnv(
  entry: GatewayModelEntry,
  sessionId: string,
  requestBaseUrl: string,
  attribution?: AiCreditsAttribution,
  trackGatewayTurn = false,
): Promise<Record<string, string>> {
  if (
    entry.origin !== 'org-gateway' ||
    !entry.organizationId ||
    !entry.baseUrl
  ) {
    throw new Error('The AI gateway route is incomplete.');
  }
  const route = await getCodexGatewayProxyService().registerRoute({
    sessionId,
    upstreamUrl: requestBaseUrl,
    trackGatewayTurn,
    allowedPaths: CLAUDE_BROKER_ALLOWED_PATHS,
    allowedQueries: CLAUDE_BROKER_ALLOWED_QUERIES,
    ...orgGatewayBrokerCredential(entry.organizationId, entry),
    forwardHeaders: CLAUDE_BROKER_FORWARD_HEADERS,
    stripCacheControl: entry.promptCachePassthrough === false,
    ...orgGatewayInferenceAdapterOption(entry),
  });
  return {
    ...buildClaudeProxyEnvForBaseUrl(
      entry,
      LOOPBACK_BROKER_AUTH_TOKEN,
      route.baseUrl,
      attribution,
    ),
    ...orgGatewayClaudeSideModelEnv(entry),
  };
}

/**
 * Codex harness proxy config. Registers a dedicated model provider that speaks
 * the Responses API to the gateway with `requires_openai_auth=false`, and
 * selects the exact gateway ID as the model. The app-server receives only an
 * opaque loopback route; the parent injects the bearer token upstream.
 */
export function buildCodexProxyConfig(
  entry: GatewayModelEntry,
  proxyBaseUrl: string,
  attribution?: AiCreditsAttribution,
): CodexProxyConfig {
  const providerId =
    entry.origin === 'org-gateway'
      ? ORG_GATEWAY_CODEX_PROVIDER_ID
      : AI_CREDITS_CODEX_PROVIDER_ID;
  const providerName =
    entry.origin === 'org-gateway'
      ? 'Organization Gateway'
      : `${BRAND.displayName} AI Credits`;
  const configOverrides: Record<string, string> = {
    [`model_providers.${providerId}.name`]: providerName,
    [`model_providers.${providerId}.base_url`]: proxyBaseUrl,
    [`model_providers.${providerId}.wire_api`]: 'responses',
    [`model_providers.${providerId}.requires_openai_auth`]: 'false',
    model_provider: providerId,
    model: entry.gatewayId,
  };
  // Static per-provider headers the app-server sends to the gateway base URL
  // (our proxy), which reads them for ledger attribution and strips them before
  // forwarding. The header names are TOML-bare-key-safe (dashes allowed) and the
  // values are percent-encoded (no spaces/quotes), so the `-c` overrides parse.
  for (const [name, value] of attributionHeaderPairs(attribution)) {
    configOverrides[`model_providers.${providerId}.http_headers.${name}`] =
      value;
  }
  return {
    env: {},
    configOverrides,
    model: entry.gatewayId,
  };
}

/**
 * Nested thread-scoped Codex provider config. Mirrors
 * {@link buildCodexProxyConfig} without exposing parent credentials.
 */
export function buildCodexProxyConfigObject(
  entry: GatewayModelEntry,
  proxyBaseUrl: string,
  attribution?: AiCreditsAttribution,
): CodexConfig {
  const providerId =
    entry.origin === 'org-gateway'
      ? ORG_GATEWAY_CODEX_PROVIDER_ID
      : AI_CREDITS_CODEX_PROVIDER_ID;
  const httpHeaders: Record<string, string> = {};
  for (const [name, value] of attributionHeaderPairs(attribution)) {
    httpHeaders[name] = value;
  }
  return {
    model_provider: providerId,
    model: entry.gatewayId,
    model_providers: {
      [providerId]: {
        name:
          entry.origin === 'org-gateway'
            ? 'Organization Gateway'
            : `${BRAND.displayName} AI Credits`,
        base_url: proxyBaseUrl,
        wire_api: 'responses',
        requires_openai_auth: false,
        ...(Object.keys(httpHeaders).length > 0
          ? { http_headers: httpHeaders }
          : {}),
      },
    },
  };
}

/**
 * Short-lived cache for the resolved routing context. `getAiCreditsRoutingContext`
 * fires blocking cloud reads (account store + the native availability read, which
 * covers the personal balance and per-org spendable headroom), and it is called
 * once per routed session spawn; without this a burst of new sessions would each
 * re-hit the network. The TTL is intentionally small so credit exhaustion is
 * reflected quickly.
 */
const ROUTING_CONTEXT_CACHE_TTL_MS = 30_000;
const cachedRoutingContexts = new Map<
  string,
  {
    value: AiCreditsRoutingContext | null;
    degraded: boolean;
    expiresAt: number;
  }
>();
let routingContextGeneration = 0;

/** Clear the memoized routing context (test seam + explicit invalidation). */
export function clearAiCreditsRoutingContextCache(): void {
  cachedRoutingContexts.clear();
  routingContextGeneration += 1;
}

// Sign-in, sign-out, guest upgrade, and token replacement all flow through the
// account store. A cached signed-out result must not survive one of those
// writes: otherwise an immediately following turn reports no billing source
// until the routing TTL expires even though the new account can pay.
subscribeCanopyCloudAccountChanges((): void => {
  clearAiCreditsRoutingContextCache();
});

/**
 * Resolve the cloud context used to gate and build AI Credits routing. Returns
 * `null` when no cloud account / secret key is available or the cloud base URL
 * is not configured (routing cannot be built in either case). Results are
 * memoized for a short TTL to avoid redundant blocking cloud reads across a
 * burst of session spawns.
 */
export async function getAiCreditsRoutingContext(
  options: { owner?: WorkOwner; forceRefresh?: boolean } | boolean = {},
): Promise<AiCreditsRoutingContext | null> {
  return (await getAiCreditsRoutingContextWithStatus(options)).context;
}

/**
 * {@link getAiCreditsRoutingContext} plus whether a `null` context came from a
 * FAILED account read rather than a real sign-out.
 *
 * Callers that must distinguish the two — billing lane resolution — have to use
 * THIS, not the context plus a separate flag read. Writing the flag atomically
 * with the value is not sufficient: the resolver reads the context early and
 * does not need the status until much later, with the org-policy `Promise.all`
 * and the native auth probe loop (~20s on a cold cache) awaiting in between.
 * Any of the other `getAiCreditsRoutingContext()` callers — session spawns, the
 * startup prewarm, the `forceRefresh` sites — can land in that window and
 * rewrite a module-level flag, so a degraded resolution would read back
 * `false` and report a CONFIRMED dead credits lane. Returning both together
 * makes every call site correct by construction instead of by await-adjacency.
 */
export async function getAiCreditsRoutingContextWithStatus(
  options: { owner?: WorkOwner; forceRefresh?: boolean } | boolean = {},
): Promise<{ context: AiCreditsRoutingContext | null; degraded: boolean }> {
  const normalized =
    typeof options === 'boolean' ? { forceRefresh: options } : options;
  const forceRefresh = normalized.forceRefresh === true;
  const owner = normalized.owner;
  const cacheKey =
    owner?.kind === 'organization'
      ? `org:${owner.organizationId}`
      : owner?.kind === 'personal'
        ? 'personal'
        : 'missing';
  for (;;) {
    const now = Date.now();
    const cachedRoutingContext = cachedRoutingContexts.get(cacheKey);
    if (
      !forceRefresh &&
      cachedRoutingContext &&
      cachedRoutingContext.expiresAt > now
    ) {
      // A degraded read is never cached (see below), so a cache hit is always a
      // conclusive answer.
      return { context: cachedRoutingContext.value, degraded: false };
    }

    const generation = routingContextGeneration;
    const context = await loadAiCreditsRoutingContext(owner);
    if (generation !== routingContextGeneration) {
      // The account changed while this load was awaiting cloud state. Retry
      // against the current account rather than returning or caching a context
      // that belongs to the prior identity.
      continue;
    }
    // The degraded status is captured ATOMICALLY with the value it qualifies.
    //
    // A process-global "was the last account read degraded?" flag cannot work
    // here: ~10 other main-process subsystems call `loadCanopyCloudAccount()`
    // (org billing, telemetry enforcement, portal sessions, feature-flag
    // targeting, …) and would rewrite it, while THIS value is memoized for its
    // own TTL. The two would then be read at different instants and disagree in
    // both directions — a later successful read elsewhere would re-mark a cached
    // degraded `null` as a CONFIRMED dead lane, and an unrelated degraded read
    // would pin a genuine sign-out at UNKNOWN so the dead-end banner never shows.
    const degraded = context === null && isCanopyCloudAccountReadDegraded();
    // A degraded read is NOT memoized: it carries no usable routing information,
    // and caching it would hold the credits lane at UNKNOWN for the full TTL
    // after the keychain recovers. Re-reading on the next call makes recovery
    // immediate.
    // A confirmed unfunded account can receive purchased credits without
    // changing account identity. Do not retain a negative answer:
    // the next normal Send must re-read eligibility rather than refuse the
    // restored draft until the 30-second routing TTL expires (CAN-5348).
    if (degraded || context?.creditsEligible === false) {
      cachedRoutingContexts.delete(cacheKey);
    } else {
      cachedRoutingContexts.set(cacheKey, {
        value: context,
        degraded: false,
        expiresAt: now + ROUTING_CONTEXT_CACHE_TTL_MS,
      });
    }
    return { context, degraded };
  }
}

async function loadAiCreditsRoutingContext(
  owner?: WorkOwner,
): Promise<AiCreditsRoutingContext | null> {
  const account = await loadCanopyCloudAccount();
  if (!account) {
    return null;
  }
  const cskToken = account.apiKey.trim();
  if (!cskToken) {
    return null;
  }

  let cloudBaseUrl: string;
  try {
    cloudBaseUrl = getCanopyCloudBaseUrl();
  } catch {
    return null;
  }

  // Native availability signal (CAN-1235): on-quota routing must activate for
  // org-covered members with spendable headroom too, not just users with a
  // personal (native or already-linked UD) balance. `personalEligible` is
  // source-agnostic; `orgSpendable` mirrors the gateway org-pool spend gate.
  //
  // The org half is already gated per-org (CAN-2311): `orgSpendable` is an
  // `.some()` over `loadOrgAiCreditsSpendable`, which reports no coverage for
  // an org that has lost the `teams` capability. So a lapsed org contributes
  // nothing here while the user's healthy orgs still make routing eligible —
  // do NOT add an account-wide lapse check at this layer, it would turn a
  // per-org gate into a kill switch.
  const availability = await loadNativeAiCreditsAvailability(owner);
  const accountIdentity =
    account.account?.id ??
    account.serverApiKeyId ??
    createHash('sha256').update(cskToken).digest('hex');
  return {
    cskToken,
    accountIdentity,
    email: account?.account?.email ?? null,
    creditsEligible: availability.personalEligible || availability.orgSpendable,
    creditsEligibilityKnown: availability.inconclusive !== true,
    cloudBaseUrl,
    // Same guest signal the default-model lane uses, so lane and spawn agree.
    guestPrincipal: isGuestAccount(account),
  };
}

/** Fire-and-forget warm of the native AI Credits availability/context cache. */
export function prewarmAiCreditsAvailability(): void {
  void resolveNavigationWorkOwner()
    .then((owner) => getAiCreditsRoutingContext({ owner }))
    .catch(() => undefined);
}

/**
 * Cache for the `aiCreditsRoutingMode` preference. The routing decision is
 * consulted on *every* session spawn across all chat surfaces, and spawn is a
 * timing-sensitive path, so the read must never block on `preferences.json`
 * disk I/O. Resolution is therefore stale-while-revalidate (mirroring
 * `getLoginShellPath`): the cached value is returned immediately (or `'off'`
 * before the first resolution) while an expired cache triggers a background
 * refresh. `prewarmAiCreditsRoutingMode()` warms it at startup and the
 * preference-save hook updates it in place, so in practice the cache is warm
 * before the first spawn.
 */
const ROUTING_MODE_CACHE_TTL_MS = 10_000;
let cachedRoutingMode: {
  value: AiCreditsRoutingMode;
  expiresAt: number;
} | null = null;
/**
 * Monotonic generation advanced on every authoritative cache write or clear
 * (CAN-9909). Asynchronous preference reads capture this before awaiting and
 * never overwrite a newer committed mode.
 */
let routingModeCacheGeneration = 0;
let routingModeRefreshInFlight = false;
const routingModeListeners = new Set<() => void>();

/** Keep source-dependent usage projections in step with the routing choice. */
export function subscribeAiCreditsRoutingModeChanges(
  listener: () => void,
): () => void {
  routingModeListeners.add(listener);
  return () => {
    routingModeListeners.delete(listener);
  };
}

function notifyRoutingModeChanged(): void {
  for (const listener of Array.from(routingModeListeners)) {
    try {
      listener();
    } catch (error: unknown) {
      logMainProcessError('AI Credits routing mode listener failed', error);
    }
  }
}

/**
 * Seed/refresh the cached routing mode synchronously (startup prewarm result,
 * preference-save keep-warm, and test seam).
 */
export function setAiCreditsRoutingModeCache(mode: AiCreditsRoutingMode): void {
  const previousMode = cachedRoutingMode?.value ?? 'off';
  routingModeCacheGeneration += 1;
  cachedRoutingMode = {
    value: mode,
    expiresAt: Date.now() + ROUTING_MODE_CACHE_TTL_MS,
  };
  if (mode !== previousMode) notifyRoutingModeChanged();
}

// A durable routing commit reaches the cache before any usage lookup is
// fenced, so a re-read never sees the previous mode (CAN-9909).
registerAiCreditsRoutingModeCommitApplier(setAiCreditsRoutingModeCache);

/** Clear the memoized routing mode (test seam + explicit invalidation). */
export function clearAiCreditsRoutingModeCache(): void {
  const previousMode = cachedRoutingMode?.value ?? 'off';
  routingModeCacheGeneration += 1;
  cachedRoutingMode = null;
  if (previousMode !== 'off') notifyRoutingModeChanged();
}

function refreshRoutingModeInBackground(): void {
  if (routingModeRefreshInFlight) {
    return;
  }
  routingModeRefreshInFlight = true;
  const startedGeneration = routingModeCacheGeneration;
  void (async (): Promise<void> => {
    try {
      const preferences = await readPreferencesFile();
      if (routingModeCacheGeneration !== startedGeneration) return;
      setAiCreditsRoutingModeCache(preferences.aiCreditsRoutingMode ?? 'off');
    } catch {
      // Keep the prior cache. The sync reader falls back to `'off'` when cold;
      // the routing decision reads the file and treats a failure as unknown.
    } finally {
      routingModeRefreshInFlight = false;
    }
  })();
}

/**
 * Warm the routing-mode cache at startup so the first session spawn reads a warm
 * value instead of the `'off'` cold default. Fire-and-forget; never blocks.
 */
export function prewarmAiCreditsRoutingMode(): void {
  refreshRoutingModeInBackground();
}

function getAiCreditsRoutingMode(): AiCreditsRoutingMode {
  const now = Date.now();
  if (cachedRoutingMode && cachedRoutingMode.expiresAt > now) {
    return cachedRoutingMode.value;
  }
  refreshRoutingModeInBackground();
  return cachedRoutingMode?.value ?? 'off';
}

/**
 * Whether a confirmed native sign-out routes through AI Credits under the
 * current routing mode: every mode except `off` (CAN-7062). Synchronous and
 * cache-backed, for cheap read sites such as the session routing signature;
 * the authoritative async decision runs at spawn. Returns `null` while the
 * mode has never been loaded, so callers degrade instead of guessing `'off'`.
 */
export function signedOutRoutesToAiCredits(): boolean | null {
  if (!cachedRoutingMode) {
    refreshRoutingModeInBackground();
    return null;
  }
  return getAiCreditsRoutingMode() !== 'off';
}

/**
 * Like {@link getAiCreditsRoutingMode}, but reads the preferences file when the
 * cache is cold instead of assuming `'off'`. The signed-out rule (CAN-7062)
 * refuses a turn in `off` mode, so a cold cache must not refuse a turn for a
 * user who chose `on-quota` or `on`. Returns `null` when the file cannot be
 * read and no earlier value is cached: the mode is unknown, not `'off'`.
 */
async function readAiCreditsRoutingModeForDecision(): Promise<AiCreditsRoutingMode | null> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (cachedRoutingMode && cachedRoutingMode.expiresAt > Date.now()) {
      return cachedRoutingMode.value;
    }
    const startedGeneration = routingModeCacheGeneration;
    try {
      const preferences = await readPreferencesFile();
      const mode = preferences.aiCreditsRoutingMode ?? 'off';
      if (routingModeCacheGeneration !== startedGeneration) {
        if (cachedRoutingMode) return cachedRoutingMode.value;
        continue;
      }
      setAiCreditsRoutingModeCache(mode);
      return mode;
    } catch {
      return cachedRoutingMode?.value ?? null;
    }
  }
  return cachedRoutingMode?.value ?? null;
}

/**
 * Emit the authoritative "is this session routing through AI Credits" status to
 * the renderer via the session event stream. Both providers call this once per
 * session spawn (after resolving routing), so a single target-keyed renderer
 * store can drive the shared status banner on every chat surface. `active`
 * reflects whether routing was actually applied (credits eligible + harness
 * match), not merely the mode/quota decision; `accountProxyRouted` whether the
 * account proxy serves the session, so account and limit surfaces follow it.
 */
export function emitAiCreditsRoutingStatus(
  emit: (data: unknown) => void | Promise<void>,
  provider: AgentProviderType,
  active: boolean,
  accountProxyRouted = false,
): void | Promise<void> {
  const event: AiCreditsRoutingStatusEventData = {
    type: AI_CREDITS_ROUTING_STATUS_EVENT_TYPE,
    active,
    ...(accountProxyRouted ? { accountProxyRouted: true } : {}),
    provider,
  };
  return emit(event);
}

/**
 * Emit a usage-limit-reached signal to the renderer via the session event
 * stream, so the shared usage-limit banner surfaces on every chat surface —
 * including ones (App Advisor) whose transcript never runs renderer-side
 * quota detection. Fed from the common provider `emitEvent` choke point, which
 * already detects native quota exhaustion (CAN-838).
 */
export function emitAiCreditsUsageLimitReached(
  emit: (data: unknown) => void | Promise<void>,
  provider: AgentProviderType,
  resetsAt?: number,
): void | Promise<void> {
  const event: AiCreditsUsageLimitEventData = {
    type: AI_CREDITS_USAGE_LIMIT_EVENT_TYPE,
    provider,
    ...(typeof resetsAt === 'number' && Number.isFinite(resetsAt)
      ? { resetsAt }
      : {}),
    detectedAt: Date.now(),
  };
  return emit(event);
}

/** Emit the distinct runtime signal for a marked hosted billing-source 402. */
export function emitAiCreditsNoBillingSource(
  emit: (data: unknown) => void | Promise<void>,
  provider: AgentProviderType,
): void | Promise<void> {
  const event: AiCreditsNoBillingSourceEventData = {
    type: AI_CREDITS_NO_BILLING_SOURCE_EVENT_TYPE,
    provider,
  };
  return emit(event);
}

/**
 * Whether AI Credits were chosen over the account proxy: an explicit "AI
 * Credits for this chat", or the global mode set to always route through AI
 * Credits. A per-chat subscription choice keeps the global mode from applying,
 * as it does for routing itself. `on-quota` does not count: it reacts to the
 * user's own plan running out, and the proxy's accounts are not that plan
 * (CAN-4090).
 */
export function isAiCreditsChosenOverAccountProxy(
  aiCreditsRouting: AiCreditsRoutingState | undefined,
  subscriptionBillingOverride?: boolean,
  routingMode = getAiCreditsRoutingMode(),
): boolean {
  // The renderer's AI Credits alerts read the same rule, so they show what
  // this decides.
  return aiCreditsOutrankAccountProxy({
    chatChoseAiCredits: aiCreditsRouting?.active === true,
    routingMode,
    subscriptionBillingOverride,
  });
}

/**
 * Decide whether a session should route through AI Credits, honoring both the
 * per-session override and the global preference. This is the single decision
 * point consulted by every chat surface's spawn path and by workflow model
 * steps.
 *
 * - Per-session `active` (from a chat surface that threaded per-tab state, e.g.
 *   a manual "just this time" activation) always wins and carries its optional
 *   `modelId` override.
 * - Global `aiCreditsRoutingMode === 'on'` routes every session from the start.
 * - Global `aiCreditsRoutingMode === 'on-quota'` routes once the given
 *   provider's native quota has been reached, as recorded in
 *   `ai-credits-quota-state`. Chats feed that latch from their session event
 *   streams; workflow steps feed it from their native usage-limit status
 *   reasons through `pipelines/pipeline-quota-latch.ts` (CAN-7256). A new
 *   surface that can hit a native limit must feed it too.
 *
 * Returns the effective model-id override (per-session `modelId` when set, else
 * undefined so the caller falls back to the session model), or `null` when
 * routing should not be attempted. Harness/credit-eligibility gating still
 * happens in the caller after this returns non-null.
 */
export function resolveAiCreditsRoutingActivation(
  storedAiCreditsRouting: AiCreditsRoutingState | undefined,
  provider: AgentProviderType,
  mode = getAiCreditsRoutingMode(),
): { modelId?: string } | null {
  const aiCreditsRouting = effectiveTabAiCreditsRouting(
    storedAiCreditsRouting,
    billedProviderFor(provider),
  );
  if (aiCreditsRouting?.active) {
    return { modelId: aiCreditsRouting.modelId };
  }
  if (mode === 'on') {
    return {};
  }
  if (mode === 'on-quota' && isProviderQuotaReached(provider)) {
    return {};
  }
  return null;
}

/**
 * Why a session is being routed through AI Credits.
 *
 * - `session-override` — a chat surface threaded a per-tab "just this time"
 *   activation (carries its optional `modelId`).
 * - `mode` — the global `aiCreditsRoutingMode` (`on`, or `on-quota` after the
 *   provider's native quota is reached) triggered routing.
 * - `no-native-auth` — the user has no native login for the selected provider
 *   and the routing mode is not `off` (`on-quota` promises to route a
 *   confirmed sign-out; `on` reaches this only on a cold mode cache). In `off`
 *   mode a confirmed sign-out is a
 *   {@link AiCreditsRoutingDecision} of kind `no-billing-source` instead
 *   (CAN-7062), never this reason.
 */
export interface AiCreditsRoutingAttempt {
  modelId?: string;
  reason: 'session-override' | 'mode' | 'no-native-auth';
}

/**
 * Outcome of {@link resolveAiCreditsRoutingDecision}.
 *
 * - `native` — attempt the provider's native login (or a non-gateway provider).
 * - `route` — route through AI Credits for the attached reason.
 * - `no-billing-source` — the provider is confirmed signed out, routing mode is
 *   `off`, and the user made no explicit credits choice for this chat. Missing
 *   native auth is not consent to spend credits (CAN-7062): interactive
 *   sessions refuse the turn with the typed `no_billing_source` error, and
 *   helper callers that pass `refuseNoBillingSource` get a
 *   `HelperNoBillingSourceError` before any spawn, which background work
 *   treats as a skip. A gateway-only model or an enforced organization
 *   gateway still routes, because no native path exists for it.
 *
 * The tagged shape keeps a non-null value from being mistaken for a route.
 * Read sites that only need "routed or not" use {@link routingAttemptOf}.
 */
export type AiCreditsRoutingDecision =
  | { kind: 'native' }
  | { kind: 'route'; attempt: AiCreditsRoutingAttempt }
  | { kind: 'no-billing-source' };

/**
 * The credits route carried by a decision, or `null` when the decision does
 * not route (`native` and `no-billing-source`). Callers that must refuse a
 * `no-billing-source` turn branch on `decision.kind` as well.
 */
export function routingAttemptOf(
  decision: AiCreditsRoutingDecision,
): AiCreditsRoutingAttempt | null {
  return decision.kind === 'route' ? decision.attempt : null;
}

/**
 * Async wrapper over {@link resolveAiCreditsRoutingActivation} that adds the
 * per-chat subscription override and the signed-out rule. Precedence is
 * **subscription-override → session-override → mode → signed-out**:
 *
 * 1. `subscriptionBillingOverride` (the user explicitly picked "My
 *    subscription") forces a native attempt for Claude/Codex, even if a cached
 *    auth or quota probe says it cannot succeed. A failed native attempt is
 *    surfaced as that failure, never silently replaced with paid credits.
 * 2. An active per-session `aiCreditsRouting` applies unless it is stale (see
 *    {@link effectiveTabAiCreditsRouting}) or superseded by that explicit
 *    subscription choice.
 * 3. The global `aiCreditsRoutingMode` (`on`, or `on-quota` once native quota
 *    is reached) routes.
 * 4. A confirmed sign-out from a gateway-routable provider routes
 *    (`no-native-auth`) in any mode except `off` (`on-quota` promises it).
 *    In `off` mode it returns `no-billing-source`: missing native auth is not
 *    consent and must not auto-enable AI Credits (CAN-7062). Credits-only
 *    accounts (ECW-9091) choose credits per chat, or turn on automatic routing.
 *    Mode `on` reaches this rule only on a cold mode cache, and routes. A real
 *    native login, an inconclusive probe, or an unreadable mode returns
 *    `native`.
 *
 * Native auth is injected as a callback so this module does not need to import
 * `provider-auth-state.ts`; an explicit subscription attempt skips the probe.
 *
 * Harness/credit eligibility gating still happens in the caller after this
 * returns a `route`.
 */
export async function resolveAiCreditsRoutingDecision(
  storedAiCreditsRouting: AiCreditsRoutingState | undefined,
  provider: AgentProviderType,
  isNativelyAuthenticated: () => Promise<boolean>,
  subscriptionBillingOverride?: boolean,
  routingMode?: AiCreditsRoutingMode,
): Promise<AiCreditsRoutingDecision> {
  const isGatewayProvider = provider === 'claude' || provider === 'codex';
  // The actual model and organization gateway requirements are checked by the
  // callers after this choice: a gateway-only model still has no native route.
  if (subscriptionBillingOverride && isGatewayProvider) {
    return { kind: 'native' };
  }

  // Stale session routing (reset, account change or allowance restoration) falls
  // through to the rules below (CAN-4200).
  const aiCreditsRouting = effectiveTabAiCreditsRouting(
    storedAiCreditsRouting,
    billedProviderFor(provider),
  );
  // 2. Per-session "just this time" activation wins over automatic modes.
  if (aiCreditsRouting?.active) {
    return {
      kind: 'route',
      attempt: {
        ...(aiCreditsRouting.modelId !== undefined
          ? { modelId: aiCreditsRouting.modelId }
          : {}),
        reason: 'session-override',
      },
    };
  }

  // 3. Global routing mode (`on` / `on-quota`). `aiCreditsRouting.active` is
  //    already handled above, so a non-null activation here is always mode-driven.
  const activation = resolveAiCreditsRoutingActivation(
    aiCreditsRouting,
    provider,
    routingMode,
  );
  if (activation) {
    return {
      kind: 'route',
      attempt: {
        ...(activation.modelId !== undefined
          ? { modelId: activation.modelId }
          : {}),
        reason: 'mode',
      },
    };
  }

  // Ollama and any future local provider are never gateway-routable, so a
  // missing native login for them must not force credit routing.
  if (!isGatewayProvider) {
    return { kind: 'native' };
  }

  // 4. Confirmed sign-out. `isProviderNativelyAuthenticated` fails CLOSED
  //    toward the subscription: every inconclusive answer is flagged
  //    `probeFailed` and returns `true`. That covers a thrown probe (timeout,
  //    parse failure, missing binary/ENOENT) AND a *successful* read that is
  //    merely indeterminate — notably Codex `{ account: null,
  //    requiresOpenaiAuth: false }`, i.e. a custom `model_provider` that does
  //    not use OpenAI auth. A `false` reaching the line below is therefore a
  //    CONFIRMED signed-out state, never a probe blip and never an unknown.
  if (await isNativelyAuthenticated()) {
    return { kind: 'native' };
  }
  // `off` makes the user choose a billing source (CAN-7062); every other mode
  // routes a confirmed sign-out. The cold-cache read goes to the preferences
  // file so an `on-quota` or `on` user is never refused on a cold start, and an
  // unreadable mode is inconclusive: go native rather than refuse or spend.
  const mode = routingMode ?? (await readAiCreditsRoutingModeForDecision());
  if (mode === null) {
    return { kind: 'native' };
  }
  if (mode !== 'off') {
    return { kind: 'route', attempt: { reason: 'no-native-auth' } };
  }
  return { kind: 'no-billing-source' };
}

/**
 * Normalized per-provider AI Credits routing override, produced by
 * {@link resolveAiCreditsRoutingOverride}. This is the single bundle consumed
 * uniformly by interactive sessions (via the extracted shared middle),
 * in-process helpers, and — as plain serializable data — pipeline subprocesses.
 *
 * - `env` — provider proxy env. For Claude the `ANTHROPIC_*` proxy vars,
 *   including the real bearer token (the Claude SDK spawns a plain
 *   subprocess, so the child needs it directly). For Codex this is always
 *   `{}` (see `buildCodexProxyConfig`): the app-server child receives only an
 *   opaque loopback route with `requires_openai_auth: false`, and the parent
 *   injects the real bearer token upstream from the gateway proxy service —
 *   the token itself never reaches the Codex child's environment. Callers
 *   that redact secret values out of Codex step output still include this
 *   field for seam-symmetry/defense-in-depth (in case a future Codex routing
 *   mode ever does need to hand the child a real credential), not because it
 *   carries one today.
 * - `codexConfig` — nested provider block supplied on `thread/start`.
 */
export interface AiCreditsRoutingOverride {
  provider: 'claude' | 'codex';
  model: string;
  env: Record<string, string>;
  /** True when this exact invocation uses an organization-owned gateway. */
  modelGatewayRouted?: boolean;
  /**
   * True when the invocation goes to the account proxy (CAN-4020). It is
   * billed to a proxy account, not AI Credits, and keeps its native model id.
   */
  accountProxyRouted?: boolean;
  accountProxyConnectionId?: string;
  /** Stable proxy identity for continuations; set with `accountProxyRouted`. */
  accountProxyAccountKey?: string;
  codexConfig?: CodexConfig;
}

/** Options for {@link resolveAiCreditsRoutingOverride}. */
export interface ResolveAiCreditsRoutingOverrideOptions {
  requiredAccountProxyConnectionId?: string;
  checkpointProxyQuota?: boolean;
  signal?: AbortSignal;
  /** Preserve an explicit native billing choice for delegated child work. */
  subscriptionBillingOverride?: boolean;
  /**
   * Whether an absent native login may route this call through AI Credits.
   *
   * This only matters outside `off` mode: in `off` mode a confirmed sign-out
   * is a `no-billing-source` decision, which never routes here regardless of
   * this option (CAN-7062); see `refuseNoBillingSource` for what the
   * call does instead.
   *
   * Defaults to `true`, matching the interactive session path: an `on-quota`
   * user's helper turn should work rather than fail with a raw
   * `Please run /login`.
   *
   * Unattended callers should pass `false`. This resolver is also the entry
   * point for scheduled background work. Without the opt-out, an automatic
   * task in `on-quota` mode can silently debit credits with no user action —
   * for a guest whose only balance was a small free grant,
   * the worktree-summary scheduler could consume the whole allowance before the
   * first message is sent, so the new no-billing-source backstop then fires on
   * the chat the user actually cares about. A background task that fails is
   * invisible and harmless; one that quietly spends the last credit is not.
   */
  allowNoNativeAuthFallback?: boolean;
  /**
   * Throw `HelperNoBillingSourceError` instead of returning `null` for a
   * `no-billing-source` decision (CAN-7062): the provider is confirmed signed
   * out, routing mode is `off`, and nothing chose credits for this work. A
   * native spawn would only fail on sign-in and leave a failed audit entry, so
   * helpers skip it. An Environment credential, which the auth probe can't
   * see, still goes native because that spawn works.
   *
   * Defaults to off, so sessions, pipelines and the pipeline admission
   * `inspect` path keep their behavior; `resolveHelperInvocation` turns it on.
   * Gateway-only models, enforced organization routes and the account proxy
   * never reach the refusal. It is computed on every call, never cached.
   */
  refuseNoBillingSource?: boolean;
  /**
   * Workspace whose Canopy Environments assignments apply, for the
   * user-supplied-credential guard. Optional — the environment has a global
   * per-runtime slot, so omitting this still resolves the globally-assigned
   * variables.
   */
  workspaceId?: string;
  /** Worktree whose branch name is attached to direct gateway requests. */
  worktreeId?: string;
  /** Runtime slot for that guard. Pipeline callers pass `'pipeline'`. */
  environmentRuntime?: 'agent' | 'pipeline';
  /**
   * Owner already bound by the invoking work, e.g. the parent chat session of
   * a delegation child. Wins over every other owner source.
   */
  workOwner?: WorkOwner | null;
  /**
   * Persisted `execution_context` of a pipeline run. Pipeline callers
   * (`environmentRuntime: 'pipeline'`) resolve the owner from it; every other
   * caller captures the navigation context when the invocation starts.
   */
  executionContext?: string;
  /**
   * Route key of the chat this work runs for, e.g. a delegation child's
   * parent. The account proxy keeps it on the parent's account when it can.
   */
  accountProxyParentSessionId?: string;
}

/**
 * Attribution for a {@link resolveAiCreditsRoutingOverride} invocation: the
 * workspace/worktree display names when a workspace is known, plus the owner
 * of the work, resolved once per invocation.
 */
export async function resolveRoutingOverrideAttribution(
  options: ResolveAiCreditsRoutingOverrideOptions,
): Promise<AiCreditsAttribution> {
  const target = {
    ...(options.workspaceId ? { projectId: options.workspaceId } : {}),
    ...(options.worktreeId ? { worktreeId: options.worktreeId } : {}),
  };
  const hasBoundWorkOwner = Object.prototype.hasOwnProperty.call(
    options,
    'workOwner',
  );
  const [names, workOwner] = await Promise.all([
    options.workspaceId
      ? resolveAiCreditsAttribution(
          options.workspaceId,
          options.worktreeId ?? '',
        )
      : Promise.resolve<AiCreditsAttribution>({}),
    hasBoundWorkOwner
      ? Promise.resolve(options.workOwner ?? undefined)
      : options.environmentRuntime === 'pipeline'
        ? resolveBackgroundWorkOwner(target, options.executionContext)
        : resolveInvocationWorkOwner(target),
  ]);
  return { ...names, ...(workOwner ? { workOwner } : {}) };
}

export async function resolveOrgGatewayCredential(
  entry: GatewayModelEntry,
  owner: WorkOwner | undefined,
): Promise<{
  baseUrl: string;
  apiKey: string;
  credentialVersion: string;
}> {
  if (
    entry.origin !== 'org-gateway' ||
    !entry.organizationId ||
    !entry.baseUrl
  ) {
    throw new Error('The AI gateway route is incomplete.');
  }
  const account = await loadCanopyCloudAccount();
  // Personal work routes to the account's Personal gateway, or to the device
  // gateway while the account names no Personal organization, and never to
  // one this computer opts out of.
  const ownerOrganizationId =
    owner?.kind === 'personal'
      ? effectivePersonalModelGateway(
          account,
          await readLocalModelGatewayProjection(),
          await readModelGatewayDeviceOptOutsForRouting(account),
        ).personalModelGateway?.organizationId
      : owner?.kind === 'organization'
        ? owner.organizationId
        : undefined;
  if (
    ownerOrganizationId?.toLowerCase() !== entry.organizationId.toLowerCase()
  ) {
    throw new Error('This model belongs to another AI gateway.');
  }
  // The key of the gateway this model belongs to, never another gateway's
  // at the same URL.
  if (MODEL_GATEWAY_OWNED_CUSTODY) {
    // The custody's lease rule decides the URL, normalizing it once.
    const leased = await leaseOrgGatewayToken(
      entry.organizationId,
      entry.baseUrl,
      entry.aiGatewayId,
    );
    if (!leased)
      throw new Error('Add your AI gateway key in Providers before sending.');
    return {
      baseUrl: entry.baseUrl,
      apiKey: leased.token,
      credentialVersion: leased.credentialVersion,
    };
  }
  const credential = await loadModelGatewayCredential(
    entry.organizationId,
    undefined,
    entry.aiGatewayId,
  );
  if (
    !credential ||
    normalizeModelGatewayBaseUrl(credential.baseUrlAtSave) !==
      normalizeModelGatewayBaseUrl(entry.baseUrl) ||
    credential.lastError
  ) {
    throw new Error('Add your AI gateway key in Providers before sending.');
  }
  return {
    baseUrl: entry.baseUrl,
    apiKey: credential.apiKey,
    credentialVersion: credential.updatedAt,
  };
}

/**
 * CAN-10598 (G-2c): the rejection identity of each key the custody leased,
 * by the lease reference its request carries, so a later 401 rejects
 * exactly that key.
 */
const leasedGatewayKeys = createModelGatewayLeaseLedger(64);

/**
 * One request's key from the custody (q-10 a): leased per request, never
 * cached, its identity kept for a 401. The version it hands out is the
 * lease's reference, which only that 401 hands back. Null without a usable
 * key.
 */
async function leaseOrgGatewayToken(
  organizationId: string,
  baseUrl: string | undefined,
  gatewayId: string | undefined,
): Promise<{ token: string; credentialVersion: string } | null> {
  if (!organizationId || !baseUrl) return null;
  const leased = await leaseModelGatewayCredential(
    organizationId,
    baseUrl,
    gatewayId,
  );
  if (!leased) return null;
  return {
    token: leased.token,
    credentialVersion: leasedGatewayKeys.remember(leased),
  };
}

/**
 * The Claude and Codex org-gateway brokers' key for each request, and the
 * 401 bookkeeping bound to the version that request sent.
 */
function orgGatewayBrokerCredential(
  organizationId: string,
  entry: Pick<GatewayModelEntry, 'baseUrl' | 'aiGatewayId'>,
): {
  resolveToken: () => Promise<{
    token: string;
    credentialVersion: string;
  } | null>;
  onCredentialRejected: (
    status: 401 | 403,
    credentialVersion?: string,
  ) => Promise<void>;
} {
  const gatewayId = entry.aiGatewayId;
  return {
    resolveToken: async () => {
      if (MODEL_GATEWAY_OWNED_CUSTODY)
        return leaseOrgGatewayToken(organizationId, entry.baseUrl, gatewayId);
      const refreshed = await loadModelGatewayCredential(
        organizationId,
        undefined,
        gatewayId,
      );
      return refreshed &&
        refreshed.baseUrlAtSave === entry.baseUrl &&
        !refreshed.lastError
        ? {
            token: refreshed.apiKey,
            credentialVersion: refreshed.updatedAt,
          }
        : null;
    },
    onCredentialRejected: (status, credentialVersion) =>
      markOrgGatewayCredentialRejected(
        organizationId,
        status,
        credentialVersion,
        undefined,
        gatewayId,
      ),
  };
}

/**
 * Record a gateway-issued auth rejection and refresh every mounted key banner.
 *
 * Only a 401 means the key is bad. A gateway answers 403 for a plan, model or
 * policy refusal with a key that still works (Vercel's free tier, a model the
 * plan excludes), so recording it blocked every later send behind "Add your
 * AI gateway key". The turn still fails with the gateway's own 403 message,
 * as the daemon broker and the web proxy already treat it.
 */
export async function markOrgGatewayCredentialRejected(
  organizationId: string,
  status: 401 | 403,
  credentialVersion?: string,
  expectedAccountId?: string,
  gatewayId?: string,
): Promise<void> {
  if (status !== 401) return;
  let updated = false;
  let changedOrganizationId = organizationId;
  try {
    if (MODEL_GATEWAY_OWNED_CUSTODY) {
      // Only the key a lease handed out: without its identity, nothing.
      const rejection = leasedGatewayKeys.identityFor(
        organizationId,
        credentialVersion,
      );
      // The banners are told the leased id, not the report's casing of it.
      if (rejection) changedOrganizationId = rejection.organizationId;
      updated =
        rejection !== undefined &&
        (await rejectLeasedModelGatewayCredential(rejection, status));
    } else {
      const rejection: Parameters<typeof markModelGatewayCredentialRejected> = [
        organizationId,
        `Gateway returned HTTP ${String(status)}.`,
        credentialVersion,
      ];
      if (expectedAccountId !== undefined) rejection[3] = expectedAccountId;
      if (gatewayId !== undefined) rejection[4] = gatewayId;
      updated = await markModelGatewayCredentialRejected(...rejection);
    }
  } catch {
    // Rejection bookkeeping is best-effort and must not replace the provider's
    // actionable HTTP error when secure storage is unavailable or unwritable.
  }
  if (!updated) return;
  // Read only when there is a change to broadcast, outside the best-effort
  // catches: the bookkeeping never depends on the host, and a missing agent
  // host (a composition bug) is not swallowed.
  const hooks = agentHostHooks();
  try {
    hooks.publishModelGatewayCredentialChanged(
      changedOrganizationId,
      gatewayId,
    );
  } catch {
    // The banner refresh is best-effort too: a failed push must not replace
    // the provider's actionable HTTP error either.
  }
}

/**
 * The single generic routing resolver. Reuses the #1216 primitives — the
 * attempt resolver (session-override → mode → automatic no-native-auth), the
 * browser-safe gateway model registry, and the short-TTL cloud context — to
 * produce a normalized override bundle, or `null` when routing should not apply.
 *
 * Native-capable models return `null` when routing is inactive or unavailable.
 * Gateway-only models instead force a route attempt and throw a clear error
 * when credits are unavailable, so helper and pipeline callers can never
 * launch them against a native provider by accident.
 */
export async function resolveAiCreditsRoutingOverride(
  model: string | undefined,
  provider: ModelHarness,
  routingState?: AiCreditsRoutingState,
  routeSessionId?: string,
  options: ResolveAiCreditsRoutingOverrideOptions = {},
): Promise<AiCreditsRoutingOverride | null> {
  return resolveRoutingOverride(
    model,
    provider,
    routingState,
    routeSessionId,
    options,
  );
}

async function resolveRoutingOverride(
  requestedModel: string | undefined,
  provider: ModelHarness,
  routingState: AiCreditsRoutingState | undefined,
  routeSessionId: string | undefined,
  options: ResolveAiCreditsRoutingOverrideOptions,
  inspector?: RoutingInspector,
): Promise<AiCreditsRoutingOverride | null> {
  if (provider !== 'claude' && provider !== 'codex') {
    return null;
  }
  const inspect = inspector?.report;
  const managed = inspector?.managed === true;
  const attributionPromise = resolveRoutingOverrideAttribution(options);
  const attribution = await attributionPromise;
  const model =
    requestedModel === undefined
      ? undefined
      : resolveOwnerGatewayModelId(requestedModel, attribution.workOwner);
  const gatewayRequirement = await getModelGatewayRequirementForOwner(
    attribution.workOwner,
    'resolveAiCreditsRoutingOverride',
  );
  const gatewayEnforced = gatewayRequirement.kind !== 'unrestricted';
  // With gateway survival, only the gateway's own models are judged below;
  // any other model under an enforced gateway still needs the app.
  if (
    inspect &&
    gatewayEnforced &&
    (!PIPELINE_GATEWAY_SURVIVAL ||
      resolveGatewayModelEntry(model)?.origin !== 'org-gateway')
  ) {
    inspect({ kind: 'app-dependent', reason: 'gateway' });
    return null;
  }
  let governed = false;
  let inspectedRoutingMode: AiCreditsRoutingMode | undefined;
  if (inspect || options.environmentRuntime === 'pipeline') {
    const preferences = await readPreferencesFileDetailed();
    if (preferences.authority === 'unreadable') {
      if (inspect) {
        inspect({ kind: 'app-dependent', reason: 'unknown' });
        return null;
      }
      // Unread consent is mode `off`, not the stale spawn-path cache: attached
      // runs keep native and mode-independent routes and never spend on it.
      inspectedRoutingMode = 'off';
    } else {
      inspectedRoutingMode =
        preferences.preferences.aiCreditsRoutingMode ?? 'off';
    }
  }
  if (inspect) {
    // A cold mode cache defaults to off, and on-quota may be inactive now.
    // Neither proves that future attempts are independent of AI Credits.
    const mode = inspectedRoutingMode ?? 'off';
    // Admission and route selection must use the same authoritative consent,
    // not a stale spawn-path cache that may still say `on` after opt-out.
    // Only `on` decides every attempt now; `on-quota` depends on later quota.
    if (mode === 'on-quota') {
      inspect({ kind: 'app-dependent', reason: 'ai-credits-on-quota' });
      return null;
    }
    if (mode === 'on' && !managed) {
      inspect({ kind: 'app-dependent', reason: 'ai-credits' });
      return null;
    }
    const policy = await readModelPolicyDecision(
      model ?? '__pipeline_native_admission__',
      attribution.workOwner,
      'pipeline-native-admission',
    );
    // A degraded or blocking answer is never managed: it pauses as before.
    if (
      policy.degraded ||
      policy.blocked ||
      isStoredModelPolicyReadDegraded()
    ) {
      inspect({ kind: 'app-dependent', reason: 'policy' });
      return null;
    }
    const orgPolicy =
      attribution.workOwner?.kind === 'personal'
        ? await readOrgModelPolicyActivityForStoredAccount(
            attribution.workOwner,
          )
        : { active: true, degraded: false };
    // The activity probe re-reads storage; a failed re-read is unknown policy.
    if (orgPolicy.degraded) {
      inspect({ kind: 'app-dependent', reason: 'policy' });
      return null;
    }
    if (orgPolicy.active) {
      if (!managed || !attribution.workOwner) {
        inspect({ kind: 'app-dependent', reason: 'policy' });
        return null;
      }
      governed = true;
    }
    if (
      (gatewayEnforced && !PIPELINE_GATEWAY_SURVIVAL) ||
      isCanopyCloudAccountReadDegraded() ||
      !(await readLocalModelGatewayProjectionStatus()).ok
    ) {
      inspect({ kind: 'app-dependent', reason: 'gateway' });
      return null;
    }
  }
  if (isUnavailableModelSelection(model, provider)) {
    throw new Error(
      'This model is no longer available. Pick another model to continue.',
    );
  }
  // A chat that chose its Claude sign-in over the proxy (CAN-10320) keeps
  // its work there, delegated and helper runs included: like "My
  // subscription", a failed sign-in fails instead of spending AI Credits.
  if (
    provider === 'claude' &&
    (routeSessionId !== undefined ||
      options.accountProxyParentSessionId !== undefined)
  )
    await prepareAccountProxyChatRoutes('claude');
  const subscriptionBillingOverride =
    options.subscriptionBillingOverride === true ||
    (provider === 'claude' &&
      [routeSessionId, options.accountProxyParentSessionId].some(
        (key) =>
          key !== undefined && accountProxyChatUsesNativeSignIn('claude', key),
      ));
  // Only AI Credits chosen for this chat or for every session beats the
  // account proxy the user turned on for this device. Stale session routing
  // is no choice, matching the attempt below (CAN-4200).
  const aiCreditsChosen = isAiCreditsChosenOverAccountProxy(
    effectiveTabAiCreditsRouting(routingState, provider),
    subscriptionBillingOverride,
    inspectedRoutingMode,
  );
  if (options.requiredAccountProxyConnectionId && aiCreditsChosen) {
    throw new Error(
      'The account proxy connection for this continuation is unavailable.',
    );
  }
  if (!aiCreditsChosen) {
    const proxyOptions = {
      harness: provider,
      requiredConnectionId: options.requiredAccountProxyConnectionId,
      signal: options.signal,
      checkpointQuota: options.checkpointProxyQuota,
      model,
      sessionId: routeSessionId ?? `ephemeral:${randomUUID()}`,
      ...(options.accountProxyParentSessionId
        ? { parentSessionId: options.accountProxyParentSessionId }
        : {}),
      resolveWorkOwner: (): Promise<WorkOwner | undefined> =>
        Promise.resolve(attribution.workOwner),
    };
    if (
      inspect &&
      (await previewAccountProxySessionRoute(proxyOptions, true))
    ) {
      inspect({ kind: 'app-dependent', reason: 'account-proxy' });
      return null;
    }
    const proxyRoute = inspect
      ? null
      : await resolveAccountProxySessionRoute(proxyOptions);
    if (proxyRoute) {
      return {
        provider,
        model:
          model ??
          (provider === 'claude' ? DEFAULT_CLAUDE_MODEL : DEFAULT_CODEX_MODEL),
        env: { ...proxyRoute.env },
        accountProxyRouted: true,
        accountProxyAccountKey: proxyRoute.accountKey,
        accountProxyConnectionId: proxyRoute.accountKey.slice(
          'account-proxy:'.length,
        ),
        ...(proxyRoute.codexConfig
          ? { codexConfig: proxyRoute.codexConfig }
          : {}),
      };
    }
  }
  let nativeAuthPromise: Promise<boolean> | undefined;
  const checkNativeAuth = (): Promise<boolean> =>
    (nativeAuthPromise ??= isProviderNativelyAuthenticatedForRouting(
      provider,
      'ai-credits-routing',
    ));
  // A `no-billing-source` decision does not route: background work has no
  // banner to ask for consent, so it must not spend credits (CAN-7062).
  // Helpers that opted in to `refuseNoBillingSource` skip it below, once the
  // gateway checks have run; other callers go native.
  const decision = await resolveAiCreditsRoutingDecision(
    routingState,
    provider,
    checkNativeAuth,
    subscriptionBillingOverride,
    inspectedRoutingMode,
  );
  const resolvedAttempt = routingAttemptOf(decision);
  // Two independent reasons to drop a `no-native-auth` attempt here. Only that
  // reason is ever dropped — an explicit `on` / `on-quota` mode or a session
  // override is a user decision and still routes, and `gatewayOnly` below still
  // forces a route for a model that has no native path at all.
  //
  // 1. An unattended caller opted out, so a scheduled background task can never
  //    spend credits the user did not choose to spend.
  // 2. The user supplies their own provider credential through Canopy
  //    Environments, which the auth probe cannot see but the helper/pipeline
  //    spawn honors. The session paths apply the same guard; without it here,
  //    helper and pipeline spawns would suppress that credential and bill
  //    credits instead (ECW-9091 review rounds 5-6).
  const dropNoNativeAuth =
    resolvedAttempt?.reason === 'no-native-auth' &&
    !gatewayEnforced &&
    (options.allowNoNativeAuthFallback === false ||
      hasUserSuppliedProviderCredential(
        provider,
        options.workspaceId,
        options.environmentRuntime,
      ));
  const attempt = dropNoNativeAuth ? null : resolvedAttempt;
  // An omitted model needs a gateway default whenever credits routing is
  // requested, regardless of the activation reason.
  const selectedModel =
    attempt?.modelId ??
    model ??
    (attempt
      ? provider === 'claude'
        ? DEFAULT_CLAUDE_MODEL
        : DEFAULT_CREDITS_CODEX_MODEL
      : undefined);
  // Helpers pass the native default explicitly, including saved retired
  // aliases. Without native auth, use its credits counterpart while retaining
  // the selected model as the session's route-cache key.
  const entry =
    resolveGatewayModelEntry(selectedModel) ??
    (attempt &&
    !gatewayEnforced &&
    selectedModel !== undefined &&
    resolveModelAlias(selectedModel) === DEFAULT_CODEX_MODEL &&
    !(await checkNativeAuth())
      ? resolveGatewayModelEntry(DEFAULT_CREDITS_CODEX_MODEL)
      : undefined);
  const routeCheck = await checkModelGatewayRoute(
    selectedModel,
    attribution.workOwner,
  );
  if (!routeCheck.ok) throw new Error(routeCheck.message);
  const gatewayOnly = entry?.gatewayOnly === true;
  const enforcedOrgRoute = gatewayEnforced && entry?.origin === 'org-gateway';
  if (inspect && PIPELINE_GATEWAY_SURVIVAL) {
    // CAN-10602: a gateway model routes every attempt to its gateway (as the
    // route below does), which the daemon serves from its own custody; any
    // other model under an enforced gateway still needs the app.
    const gateway =
      entry?.origin === 'org-gateway' && (gatewayOnly || enforcedOrgRoute)
        ? await inspectGatewayRoute(entry, managed)
        : undefined;
    if (gateway === 'needs-account') {
      inspect({
        kind: 'app-dependent',
        reason: 'gateway',
        accountGateway: true,
      });
      return null;
    }
    if (gateway) {
      inspect(governed ? { ...gateway, governed } : gateway);
      return null;
    }
    if (gatewayEnforced || entry?.origin === 'org-gateway') {
      inspect({ kind: 'app-dependent', reason: 'gateway' });
      return null;
    }
  }
  if (inspect) {
    // Managed: AI Credits the user turned on for every attempt is a route the
    // daemon broker serves. A gateway, a gateway-only model or a fallback for
    // missing native sign-in (which a later sign-in changes) stays with the app.
    if (
      managed &&
      attempt?.reason === 'mode' &&
      entry &&
      !gatewayOnly &&
      !gatewayEnforced &&
      entry.origin !== 'org-gateway'
    ) {
      inspect(
        governed
          ? { kind: 'ai-credits', runtimeModel: entry.gatewayId, governed }
          : { kind: 'ai-credits', runtimeModel: entry.gatewayId },
      );
      return null;
    }
    if (
      governed &&
      !attempt &&
      !gatewayOnly &&
      entry?.origin !== 'org-gateway'
    ) {
      inspect({ kind: 'native', governed });
      return null;
    }
    inspect(
      attempt ||
        gatewayOnly ||
        enforcedOrgRoute ||
        entry?.origin === 'org-gateway'
        ? {
            kind: 'app-dependent',
            reason:
              gatewayOnly || enforcedOrgRoute || entry?.origin === 'org-gateway'
                ? 'gateway'
                : 'ai-credits',
          }
        : { kind: 'native' },
    );
    return null;
  }
  if (!attempt && !gatewayOnly && !enforcedOrgRoute) {
    // Gateway-only models, enforced organization routes, the account proxy
    // and the `inspect` path have all returned or routed by now. A native
    // spawn here would only fail on sign-in, unless an Environment credential
    // the auth probe can't see supplies the login (CAN-7062).
    if (
      options.refuseNoBillingSource === true &&
      decision.kind === 'no-billing-source' &&
      !hasUserSuppliedProviderCredential(
        provider,
        options.workspaceId,
        options.environmentRuntime,
      )
    ) {
      throw new HelperNoBillingSourceError(provider);
    }
    return null;
  }
  if (!entry) {
    return null;
  }
  if (entry.origin === 'org-gateway') {
    const credential = await resolveOrgGatewayCredential(
      entry,
      attribution.workOwner,
    );
    // E2E builds route the declared HTTPS gateway through the deterministic
    // local provider surface. Production bundles fold this to the exact URL
    // delivered by the organization policy.
    const requestBaseUrl = getMockLlmOrigin() ?? credential.baseUrl;
    if (provider === 'claude') {
      return {
        provider,
        model: entry.gatewayId,
        modelGatewayRouted: true,
        env: await buildBrokeredOrgGatewayClaudeEnv(
          entry,
          routeSessionId ?? `ephemeral:${randomUUID()}`,
          requestBaseUrl,
          attribution,
        ),
      };
    }
    const route = await getCodexGatewayProxyService().registerRoute({
      sessionId: routeSessionId ?? `ephemeral:${randomUUID()}`,
      upstreamUrl: buildOrgGatewayCodexBaseUrl(requestBaseUrl),
      allowedPaths: CODEX_BROKER_ALLOWED_PATHS,
      ...orgGatewayBrokerCredential(entry.organizationId ?? '', entry),
      stripCacheControl: entry.promptCachePassthrough === false,
      ...orgGatewayInferenceAdapterOption(entry),
    });
    return {
      provider,
      model: entry.gatewayId,
      modelGatewayRouted: true,
      env: {},
      codexConfig: buildCodexProxyConfigObject(
        entry,
        route.baseUrl,
        attribution,
      ),
    };
  }
  // Resolve the immutable work owner before eligibility so the cache key and
  // every token refresh probe the same funding scope as the request header.
  const context = await getAiCreditsRoutingContext({
    owner: attribution.workOwner,
  });
  if (!context || !context.creditsEligible) {
    if (gatewayOnly) {
      const message = buildAiCreditsRequiredError(BRAND.displayName);
      // CAN-5727: a settled empty balance is a credits refusal a schedule
      // holds on; a failed or inconclusive read is an ordinary failure.
      if (context !== null && context.creditsEligibilityKnown)
        throw new PipelineCreditsRefusalError(message, {
          billing_owner: attribution.workOwner
            ? serializeWorkspaceContext(attribution.workOwner)
            : '',
        });
      throw new Error(message);
    }
    return null;
  }
  if (provider === 'claude') {
    if (routeSessionId) {
      const route = await getCodexGatewayProxyService().registerRoute({
        sessionId: routeSessionId,
        upstreamUrl: buildProxyBaseUrl(context.cloudBaseUrl, 'claude'),
        allowedPaths: CLAUDE_BROKER_ALLOWED_PATHS,
        allowedQueries: CLAUDE_BROKER_ALLOWED_QUERIES,
        resolveToken: async () => {
          const refreshed = await getAiCreditsRoutingContext({
            owner: attribution.workOwner,
            forceRefresh: true,
          });
          return refreshed?.accountIdentity === context.accountIdentity
            ? refreshed.cskToken
            : null;
        },
        forwardHeaders: [
          'anthropic-beta',
          'anthropic-version',
          'user-agent',
          'x-stainless-arch',
          'x-stainless-lang',
          'x-stainless-os',
          'x-stainless-package-version',
          'x-stainless-retry-count',
          'x-stainless-runtime',
          'x-stainless-runtime-version',
          'x-stainless-timeout',
        ],
      });
      return {
        provider,
        model: entry.gatewayId,
        env: buildClaudeProxyEnvForBaseUrl(
          entry,
          LOOPBACK_BROKER_AUTH_TOKEN,
          route.baseUrl,
          attribution,
          { guestPrincipal: context.guestPrincipal },
        ),
      };
    }
    return {
      provider,
      model: entry.gatewayId,
      env: buildClaudeProxyEnv(
        entry,
        context.cskToken,
        context.cloudBaseUrl,
        attribution,
        { guestPrincipal: context.guestPrincipal },
      ),
    };
  }
  const route = await getCodexGatewayProxyService().registerRoute({
    sessionId: routeSessionId ?? `ephemeral:${randomUUID()}`,
    upstreamUrl: buildProxyBaseUrl(context.cloudBaseUrl, 'codex'),
    allowedPaths: CODEX_BROKER_ALLOWED_PATHS,
    resolveToken: async () => {
      const refreshed = await getAiCreditsRoutingContext({
        owner: attribution.workOwner,
        forceRefresh: true,
      });
      return refreshed?.accountIdentity === context.accountIdentity
        ? refreshed.cskToken
        : null;
    },
  });
  const proxy = buildCodexProxyConfig(entry, route.baseUrl, attribution);
  return {
    provider,
    model: entry.gatewayId,
    env: proxy.env,
    codexConfig: buildCodexProxyConfigObject(entry, route.baseUrl, attribution),
  };
}
