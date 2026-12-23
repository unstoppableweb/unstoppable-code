// ---------------------------------------------------------------------------
// Cloud (/chat) model-catalog projection (CAN-2539).
//
// Core's `listModelDefinitions()` is the raw universe: every active model the
// runner can address, including experimental and internal definitions no
// client surface curates. The desktop picker shows only the package.json-
// derived registry, and the web side already owns two package-derived
// projections of that same registry: the seeded `ai_gateway_models` rows
// (native Claude/Codex rows generated from package.json plus the authored
// gateway-only segment) and the generated native-only pin list. This module
// aligns the cloud picker with that curated set and joins the gateway
// catalog's descriptions onto Core rows that lack their own.
// ---------------------------------------------------------------------------

import {
  AI_GATEWAY_MODEL_CATALOG_VERSION,
  type AiGatewayHarness,
} from '@canopy/protocol/ai-gateway-models';
import {
  GUEST_ALLOWED_MODELS,
  GUEST_DEFAULT_MODEL_ID,
  type CanopyOrgEnforcedSettings,
  type GuestAllowedModel,
} from '@canopy/protocol';
import type { CoreModelDefinition } from '@/lib/agentic-core/types';
import { getAgenticCoreConfig } from '@/lib/agentic-core/config';
import { getCoreFacade } from '@/lib/agentic-core/core-facade';
import { loadCoreModelDefinitionSnapshot } from '@/lib/agentic-core/core-model-definition-snapshot';
import { getActiveAiGatewayModelCatalog } from '@/lib/ai-gateway-models/catalog-service';
import { NATIVE_ONLY_MODELS } from '@/lib/generated/native-only-models';
import { GuestModelUnavailableError } from '@/lib/cloud/guest-model-error';
import { createModelLibraryAccessResolver } from '@/lib/billing/model-library-access';
import { isModelLibraryRequiresPurchaseForBrowserUser } from '@/lib/feature-flags/model-library';
import type { ModelLibraryAccess } from '@canopy/protocol';
import { loggerFor } from '@/lib/logger';
import {
  getModelPolicyForUser,
  isCoreModelBlockedByPolicy,
  isModelBlockedByPolicy,
} from '@/lib/model-policy/model-policy-service';
import type { VerifiedWorkOwner } from '@/lib/work-owner/verified-work-owner';
import { withCloudGatewayModels } from './cloud-gateway-models';
import { withCloudProviderKeyModels } from './cloud-provider-key-models';
import type { CloudModelGatewayNotice } from './model-catalog-projection';

const log = loggerFor('cloud/model-catalog');

export { GuestModelUnavailableError };

// Cloud metadata for models without an active desktop gateway catalog row.
const CLOUD_ONLY_MODELS: readonly CloudCurationModel[] = [
  {
    id: 'gpt-6-astra',
    gatewayId: 'openai/gpt-6-astra',
    recommendedHarness: 'codex',
    contextWindow: 1_050_000,
  },
  {
    id: 'claude-fable-5.1',
    gatewayId: 'anthropic/claude-fable-5.1',
    recommendedHarness: 'claude',
    contextWindow: 1_000_000,
  },
  {
    id: 'claude-opus-5.6',
    gatewayId: 'anthropic/claude-opus-5.6',
    recommendedHarness: 'claude',
    contextWindow: 1_000_000,
  },
  {
    id: 'claude-sonnet-5.6',
    gatewayId: 'anthropic/claude-sonnet-5.6',
    recommendedHarness: 'claude',
    contextWindow: 1_000_000,
  },
];

export interface CloudModelOption {
  readonly id: string;
  readonly libraryEligibility?: 'available' | 'locked';
  /** Canonical priced execution identity; the Core definition id stays `id`. */
  readonly gatewayId?: string;
  readonly label: string;
  readonly contextWindow?: number;
  /**
   * Human-readable summary for the picker row. Core's own description when it
   * declares one, otherwise the curated gateway catalog's (matched on gateway
   * id). Absent stays absent — never an empty string the menu would render as
   * a blank line.
   */
  readonly description?: string;
  /** Place this model in the nested More menu for its family. */
  readonly showMoreOnly?: boolean;
  readonly provider: string | null;
  /** Effective AI SDK adapter selected for this model. */
  readonly harness?: AiGatewayHarness;
  /** Exact Fast-mode gateway slug from Core; null means unsupported. */
  readonly fastGatewayId?: string | null;
  /** Browser-safe capability bit supplied by Core. */
  readonly fastModeSupported?: boolean;
  /**
   * Core's declared thinking levels, preserving the tri-state (CAN-2339 §9
   * A2): ABSENT means Core predates the field (legacy/unknown — the client
   * falls back to its provider-level cycle), `[]` means explicitly
   * non-thinking (control hidden), non-empty is the exact declared set.
   * Collapsing absence into `[]` here would make every version-skewed Core
   * model look explicitly non-thinking.
   */
  readonly thinkingLevels?: readonly string[];
  readonly family: string | null;
  /** Core's display name for the family, for picker section headings. */
  readonly familyLabel: string | null;
  /**
   * Served by the work owner's own AI gateway (CAN-5811), or by the person's
   * own Anthropic or OpenAI key (`provider-key`, `byok/` rows).
   */
  readonly funding?: 'org-gateway' | 'provider-key';
  /** The preset gateway serving an `org-gateway` row (CAN-6444). */
  readonly gatewayPresetId?: string;
}

export interface CloudModelCatalogResponse {
  readonly modelLibrary?: ModelLibraryAccess;
  readonly models: readonly CloudModelOption[];
  /** Explicit Core harness bindings for picker-visible models only. */
  readonly modelHarnesses: Readonly<Record<string, AiGatewayHarness>>;
  readonly defaultModelId: string | null;
  readonly defaultModelBlocked: boolean;
  /** Distinct from a successfully resolved, genuinely unset persona default. */
  readonly defaultModelUnavailable?: true;
  /** Policy-filtered override for an unavailable default in an enforcing org. */
  readonly defaultModelFallbackId?: string;
  readonly modelGatewayNotice?: CloudModelGatewayNotice;
}

/** The slice of a curated gateway row this projection consumes. */
export interface CloudCurationModel {
  /** Client model id — the desktop registry id (`claude-opus-5`, ...). */
  readonly id: string;
  /** Vendor-prefixed gateway id (`anthropic/claude-opus-5`, ...). */
  readonly gatewayId: string;
  readonly description?: string;
  readonly showMoreOnly?: boolean;
  readonly recommendedHarness: AiGatewayHarness;
  readonly contextWindow?: number;
}

/**
 * The active AI Gateway catalog rows, or `null` when they cannot be read.
 *
 * Curation and descriptions are best-effort garnish on the catalog the
 * composer depends on: a database hiccup must degrade to the uncurated,
 * undescribed picker rather than fail the whole route.
 */
export async function loadCloudCurationModels(): Promise<
  readonly CloudCurationModel[] | null
> {
  try {
    const catalog = await getActiveAiGatewayModelCatalog(
      AI_GATEWAY_MODEL_CATALOG_VERSION,
    );
    if (catalog.models.length === 0) return [];
    return [
      ...catalog.models.map((model) => ({
        id: model.id,
        gatewayId: model.gatewayId,
        ...(model.description ? { description: model.description } : {}),
        ...(model.showMoreOnly ? { showMoreOnly: true } : {}),
        recommendedHarness: model.recommendedHarness,
        contextWindow: model.contextWindow,
      })),
      ...CLOUD_ONLY_MODELS,
    ];
  } catch (error) {
    log.warn('cloud model curation data unavailable; failing open', { error });
    return null;
  }
}

// A display hint must not hold the composer behind Core's 60-second network
// deadline. The shared facade lookup continues and fills its cache after this
// wait expires; cancelling it would also cancel other requests using it.
const DEFAULT_MODEL_DISPLAY_DEADLINE_MS = 1_000;

/** Best-effort display default; Core still owns runtime default resolution. */
async function resolveDefaultModelId(
  signal?: AbortSignal,
): Promise<{ readonly id: string | null; readonly unavailable: boolean }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const definition = await Promise.race([
      getCoreFacade().getAgentDefinition(
        getAgenticCoreConfig().cloudAgentId,
        signal === undefined ? undefined : { signal },
      ),
      new Promise<null>((resolve) => {
        timer = setTimeout(
          () => resolve(null),
          DEFAULT_MODEL_DISPLAY_DEADLINE_MS,
        );
      }),
    ]);
    return {
      id: definition?.defaultAgentModelDefinition?.id ?? null,
      unavailable: definition === null,
    };
  } catch {
    return { id: null, unavailable: true };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** `anthropic/claude-opus-5` → `claude-opus-5`; an unprefixed id is itself. */
function clientModelId(gatewayId: string): string {
  return gatewayId.slice(gatewayId.indexOf('/') + 1);
}

/**
 * Whether a Core definition is one of the models a GUEST may run.
 *
 * This is what the cloud-chat reset rule tests against, so a guest chat
 * legitimately sitting on another allowlisted model (GPT 5.6 Luna, DeepSeek V4
 * Pro, Claude Haiku 5.5) is left alone rather than migrated onto the GPT 6 Luna
 * pin. Resetting on "differs from the pin" instead would silently move every
 * desktop guest off the shipped AI-Credits lane default.
 *
 * EXACT SPELLINGS ONLY — deliberately NOT a match that strips the vendor
 * prefix off `gatewayId`. An ALLOWLIST must not widen: under that strip a Core
 * row spelled `other-vendor/gpt-6-luna` reduces to
 * `gpt-6-luna` and reads as allowlisted, which is exactly the near-miss
 * `@canopy/protocol`'s `isGuestAllowedModelId` refuses and pins with a test.
 * The gate on the paying path and the gate here must judge the same spellings,
 * or a model the proxy would refuse is one cloud chat happily pins a guest to.
 *
 * Nothing is lost by dropping the strip: `GUEST_ALLOWED_MODELS` enumerates BOTH
 * the bare id and the vendor-prefixed gateway id for every row, so each
 * legitimate spelling is still matched — just written out instead of derived.
 */
export function isGuestAllowedCoreDefinition(
  definition: CoreModelDefinition,
): boolean {
  return GUEST_ALLOWED_MODELS.some((model) =>
    coreDefinitionIsGuestModel(definition, model),
  );
}

/**
 * Exact-spelling match of one Core definition against one allowlist row.
 *
 * Both of the definition's identifiers are compared against both of the row's
 * enumerated spellings, with no prefix stripping. See
 * `isGuestAllowedCoreDefinition` for why.
 */
function coreDefinitionIsGuestModel(
  definition: CoreModelDefinition,
  model: GuestAllowedModel,
): boolean {
  return (
    definition.id === model.id ||
    definition.id === model.gatewayId ||
    definition.gatewayId === model.id ||
    definition.gatewayId === model.gatewayId
  );
}

/**
 * The active, catalog-visible Core row for `GUEST_DEFAULT_MODEL_ID`.
 *
 * Exact spellings, for the same reason `isGuestAllowedCoreDefinition` uses
 * them: this picks the row a guest will be PINNED to, so a prefix-stripped
 * match could hand Core `other-vendor/gpt-6-luna` as the guest default — a
 * model the proxy's own allowlist would then refuse on the first turn.
 */
function findGuestDefaultDefinition(
  definitions: readonly CoreModelDefinition[],
  visibleModels: readonly CloudModelOption[],
): CoreModelDefinition | undefined {
  const guestDefault = GUEST_ALLOWED_MODELS.find(
    (model) => model.id === GUEST_DEFAULT_MODEL_ID,
  );
  if (guestDefault === undefined) return undefined;
  const visibleIds = new Set(visibleModels.map((model) => model.id));
  return definitions.find(
    (definition) =>
      definition.isActive !== false &&
      coreDefinitionIsGuestModel(definition, guestDefault) &&
      visibleIds.has(definition.id),
  );
}

/**
 * Highlight the guest model as the catalog default, for a composer whose next
 * send runs as a guest.
 *
 * A guest's chat runs `GUEST_DEFAULT_MODEL_ID` whatever Core's persona default
 * is, so showing the persona default would display one model and run another.
 * Display only: listing, policy, and the fallback pin are unchanged, and the
 * persona default stays when the guest model is not in this catalog.
 */
function withGuestDisplayDefault(
  catalog: CloudModelCatalogResponse,
  definitions: readonly CoreModelDefinition[],
): CloudModelCatalogResponse {
  const guestDefault = findGuestDefaultDefinition(definitions, catalog.models);
  return guestDefault === undefined
    ? catalog
    : { ...catalog, defaultModelId: guestDefault.id };
}

/**
 * The CORE DEFINITION ID a guest's cloud chat must be pinned to — the create
 * pin and the reset target.
 *
 * REFUSES rather than substituting when GPT 6 Luna is absent from Core,
 * inactive, or filtered out of the user's catalog projection. Falling back to
 * `catalog.defaultModelId` is not safe here: it is `null` in an unseeded
 * environment and whenever `buildCuratedIdSet` fails open, and passing
 * `undefined` on to Core means "use the persona default" — unbounded.
 */
export async function resolveGuestCloudModelDefinitionId(
  userId: number,
  options?: {
    readonly signal?: AbortSignal;
    readonly owner?: VerifiedWorkOwner;
  },
): Promise<string> {
  // Core owns the definition ids; the catalog owns visibility. Both are needed:
  // the snapshot to translate `gpt-6-luna` into Core's opaque id, the catalog
  // to prove that id survived curation and org policy for THIS user.
  //
  // An UNREADABLE read is mapped to `GuestModelUnavailableError` rather than
  // propagated raw (CAN-3026 review round 2). Semantically the two cases are
  // the same thing — "this environment cannot currently prove any model is
  // allowed for a guest" — and callers already map that to 503. Letting the
  // raw rejection escape meant a Core network failure surfaced as a 500 while
  // an empty catalog surfaced as a 503, for one indistinguishable condition.
  // It also fails closed either way: no model is returned.
  let definitions: readonly CoreModelDefinition[];
  let catalog: Awaited<ReturnType<typeof loadCloudModelCatalogForUser>>;
  try {
    [definitions, catalog] = await Promise.all([
      loadCoreModelDefinitionSnapshot(options),
      loadCloudModelCatalogForUserWithoutAccess(userId, options),
    ]);
  } catch (error) {
    log.error('guest cloud model resolution could not read Core', {
      userId,
      error,
    });
    throw new GuestModelUnavailableError();
  }
  const match = findGuestDefaultDefinition(definitions, catalog.models);
  if (match === undefined) {
    // Logged every time: each occurrence is a guest who cannot start a chat
    // at all.
    log.error('no guest-allowed cloud model is available', {
      userId,
      guestDefaultModelId: GUEST_DEFAULT_MODEL_ID,
    });
    throw new GuestModelUnavailableError();
  }
  return match.id;
}

/**
 * The curated id universe, or `null` when curation must fail open. Contains
 * both spellings of every curated model — the vendor-prefixed gateway id and
 * the bare client model id — plus the generated native-only pins, so a Core
 * definition matches however Core spells its `gatewayId`.
 */
function buildCuratedIdSet(
  curationModels: readonly CloudCurationModel[] | null,
): ReadonlySet<string> | null {
  if (curationModels === null) return null;
  if (curationModels.length === 0) {
    // An unseeded environment. The native-only pins alone would blank nearly
    // the whole picker, which is exactly the failure mode fail-open exists to
    // prevent.
    log.warn('AI Gateway model catalog is empty; skipping cloud curation');
    return null;
  }
  const ids = new Set<string>();
  for (const model of curationModels) {
    ids.add(model.gatewayId);
    ids.add(model.id);
  }
  for (const model of NATIVE_ONLY_MODELS) {
    ids.add(model.id);
  }
  return ids;
}

/**
 * Whether a Core definition names a curated model. A definition with no
 * `gatewayId` cannot be attributed to the curated registry and is treated as
 * uncurated — the same stance the org model policy takes on unattributable
 * definitions.
 */
function isCuratedDefinition(
  definition: CoreModelDefinition,
  curatedIds: ReadonlySet<string>,
): boolean {
  const gatewayId = definition.gatewayId;
  if (!gatewayId) return false;
  return curatedIds.has(gatewayId) || curatedIds.has(clientModelId(gatewayId));
}

function resolveDescription(
  definition: CoreModelDefinition,
  curationModels: readonly CloudCurationModel[] | null,
): string | undefined {
  if (definition.description) return definition.description;
  const gatewayId = definition.gatewayId;
  if (!gatewayId || curationModels === null) return undefined;
  const match = curationModels.find(
    (model) =>
      model.gatewayId === gatewayId || model.id === clientModelId(gatewayId),
  );
  // Truthy, not `!== undefined`: an empty description column must stay off
  // the wire rather than render as a blank line.
  return match?.description ? match.description : undefined;
}

function resolveContextWindow(
  definition: CoreModelDefinition,
  curationModels: readonly CloudCurationModel[] | null,
): number | undefined {
  const coreContextWindow = definition.contextWindow;
  if (typeof coreContextWindow === 'number' && coreContextWindow > 0) {
    return coreContextWindow;
  }
  const gatewayId = definition.gatewayId;
  if (!gatewayId || curationModels === null) return undefined;
  const clientId = clientModelId(gatewayId);
  return curationModels.find(
    (model) => model.gatewayId === gatewayId || model.id === clientId,
  )?.contextWindow;
}

/**
 * Resolve execution metadata without guessing from the model vendor.
 *
 * Core's own binding wins when it declares one: it is the harness the runtime
 * will actually run, and therefore what decides which models share a runtime
 * — a chat can move between models on one harness and keep its conversation,
 * but not across harnesses.
 *
 * An explicit `null` is a decision too, not an absence: core leaves a row
 * unbound and then defaults it per surface, and for the cloud-assistant
 * sessions this catalog serves that default is Codex. Reporting nothing there
 * would leave the picker unconstrained for models that certainly run on
 * Codex. Only an ABSENT field is genuinely unknown — a core that predates the
 * field. The curated recommendation may still label that picker row, but must
 * never become authoritative runtime metadata for a chat.
 */
export function resolveExplicitCoreHarness(
  definition: CoreModelDefinition,
): AiGatewayHarness | undefined {
  if (definition.harness === 'CLAUDE_CODE') return 'claude';
  if (definition.harness === 'CODEX') return 'codex';
  if (definition.harness === null) return 'codex';
  return undefined;
}

/** Picker display harness, using curation only when older Core omitted it. */
function resolveHarness(
  definition: CoreModelDefinition,
  curationModels: readonly CloudCurationModel[] | null,
): AiGatewayHarness | undefined {
  const coreHarness = resolveExplicitCoreHarness(definition);
  if (coreHarness !== undefined) return coreHarness;
  const gatewayId = definition.gatewayId;
  if (!gatewayId) return undefined;
  const clientId = clientModelId(gatewayId);
  const curated = curationModels?.find(
    (model) => model.gatewayId === gatewayId || model.id === clientId,
  );
  if (curated) return curated.recommendedHarness;
  return NATIVE_ONLY_MODELS.find((model) => model.id === clientId)
    ?.recommendedHarness;
}

function resolveShowMoreOnly(
  definition: CoreModelDefinition,
  curationModels: readonly CloudCurationModel[] | null,
): boolean {
  const gatewayId = definition.gatewayId;
  if (!gatewayId) return false;
  const clientId = clientModelId(gatewayId);
  const curated = curationModels?.find(
    (model) => model.gatewayId === gatewayId || model.id === clientId,
  );
  if (curated) return curated.showMoreOnly === true;
  const nativeOnly = NATIVE_ONLY_MODELS.find((model) => model.id === clientId);
  return nativeOnly !== undefined && 'showMoreOnly' in nativeOnly;
}

/**
 * Project Core's model definitions onto the cloud picker catalog: active
 * definitions only, org-model-policy filtered, curated to the package-derived
 * registry (fail-open), with descriptions joined from the gateway catalog.
 */
export function buildCloudModelCatalog(input: {
  readonly definitions: readonly CoreModelDefinition[];
  readonly defaultModelId: string | null;
  readonly policy: readonly CanopyOrgEnforcedSettings[];
  readonly curationModels: readonly CloudCurationModel[] | null;
  readonly owner?: VerifiedWorkOwner;
}): CloudModelCatalogResponse {
  const { definitions, defaultModelId, policy, curationModels, owner } = input;
  const eligible = definitions
    .filter((model) => model.isActive !== false)
    .filter((model) => !isCoreModelBlockedByPolicy(model, policy, owner));

  const curatedIds = buildCuratedIdSet(curationModels);
  let curated = eligible;
  if (curatedIds !== null) {
    curated = eligible.filter(
      (model) =>
        isCuratedDefinition(model, curatedIds) ||
        // The persona default stays visible even when uncurated: Core runs it
        // for every turn carrying no override, so hiding it would leave the
        // picker unable to show what the chat is actually on.
        model.id === defaultModelId,
    );
    if (curated.length === 0 && eligible.length > 0) {
      log.warn(
        'cloud model curation removed every Core definition; failing open',
        { eligibleCount: eligible.length },
      );
      curated = eligible;
    }
  }

  const modelHarnessEntries: Array<readonly [string, AiGatewayHarness]> =
    curated.flatMap((definition) => {
      const harness = resolveExplicitCoreHarness(definition);
      return harness === undefined ? [] : [[definition.id, harness]];
    });
  const modelHarnesses: Readonly<Record<string, AiGatewayHarness>> =
    Object.fromEntries(modelHarnessEntries);

  const options: CloudModelOption[] = curated.map((model) => {
    const description = resolveDescription(model, curationModels);
    const contextWindow = resolveContextWindow(model, curationModels);
    const harness = resolveHarness(model, curationModels);
    const showMoreOnly = resolveShowMoreOnly(model, curationModels);
    return {
      id: model.id,
      ...(model.gatewayId === undefined ? {} : { gatewayId: model.gatewayId }),
      label: model.name,
      ...(contextWindow === undefined ? {} : { contextWindow }),
      ...(description !== undefined ? { description } : {}),
      provider: model.provider ?? null,
      ...(harness !== undefined ? { harness } : {}),
      ...(showMoreOnly ? { showMoreOnly: true } : {}),
      ...(model.fastGatewayId !== undefined
        ? {
            fastGatewayId: model.fastGatewayId,
          }
        : {}),
      ...(model.fastModeSupported !== undefined ||
      model.fastGatewayId !== undefined
        ? {
            fastModeSupported:
              model.fastModeSupported ?? model.fastGatewayId !== null,
          }
        : {}),
      // Conditional spread, not `?? []`: absence is a meaningful state of its
      // own (see CloudModelOption.thinkingLevels) and must stay off the wire.
      ...(model.thinkingEffortLevels !== undefined
        ? { thinkingLevels: model.thinkingEffortLevels }
        : {}),
      family: model.agentModelFamily?.identifier ?? null,
      familyLabel: model.agentModelFamily?.name ?? null,
    };
  });
  const defaultInCatalog =
    defaultModelId !== null &&
    options.some((option) => option.id === defaultModelId);
  return {
    models: options,
    // Only picker-visible ids are exposed. Historical bindings are resolved
    // for an owned chat by its transcript endpoint instead of enumerating
    // inactive, policy-blocked, or internal Core definitions here.
    modelHarnesses,
    // Only when the default is actually in the catalog — a stale or inactive
    // id would leave the picker highlighting a row that does not exist. Core's
    // persona default is the only source: a web-side preferred default drifts
    // from what Core runs for a chat that sends no override.
    defaultModelId: defaultInCatalog ? defaultModelId : null,
    /**
     * Whether the persona default was removed by the ORG MODEL POLICY
     * specifically, as opposed to simply not being seeded.
     *
     * `defaultModelId: null` alone cannot carry this: an unseeded environment
     * produces the same null, and the client's response to the two is
     * opposite. When the default is merely unseeded the client must keep
     * sending NO override so Core resolves the persona default itself; when
     * the default is BLOCKED, sending no override runs the blocked model, so
     * the client has to pin an allowed one instead — and the message route
     * rejects the absent-override turn either way, which without this flag
     * would surface as an unexplained 403 on a chat the member never picked a
     * model for.
     */
    defaultModelBlocked:
      !defaultInCatalog &&
      defaultModelId !== null &&
      definitions.some(
        (model) =>
          model.id === defaultModelId &&
          model.isActive !== false &&
          isCoreModelBlockedByPolicy(model, policy, owner),
      ),
  };
}

/**
 * Load the exact user-visible Cloud catalog. Both the picker route and model
 * mutation validation use this entry point so a crafted PATCH cannot select a
 * raw Core definition that the curated picker intentionally hides.
 *
 * Pass `guestDisplayDefault` only from surfaces that DISPLAY the catalog to a
 * minted guest; see `withGuestDisplayDefault`.
 */
async function loadCloudModelCatalogForUserWithoutAccess(
  userId: number,
  options?: {
    readonly signal?: AbortSignal;
    readonly modelDefinitionId?: string;
    readonly policy?: readonly CanopyOrgEnforcedSettings[];
    readonly guestDisplayDefault?: boolean;
    readonly modelLibrary?: ModelLibraryAccess;
    readonly owner?: VerifiedWorkOwner;
  },
): Promise<CloudModelCatalogResponse> {
  const [definitions, defaultModel, policy, curationModels] = await Promise.all(
    [
      loadCoreModelDefinitionSnapshot(
        options?.signal === undefined ? undefined : { signal: options.signal },
      ),
      options?.modelDefinitionId === undefined
        ? resolveDefaultModelId(options?.signal)
        : { id: null, unavailable: false },
      options?.policy ?? getModelPolicyForUser(userId),
      loadCloudCurationModels(),
    ],
  );
  const personaCatalog = buildCloudModelCatalog({
    definitions,
    defaultModelId: defaultModel.id,
    policy,
    curationModels,
    owner: options?.owner,
  });
  const catalog =
    options?.guestDisplayDefault === true
      ? withGuestDisplayDefault(personaCatalog, definitions)
      : personaCatalog;
  if (
    options?.modelDefinitionId !== undefined &&
    !catalog.models.some((model) => model.id === options.modelDefinitionId)
  ) {
    // Keep curated selections off the persona lookup path. An uncurated
    // persona default is also visible in the picker, but may only bypass
    // curation when Core confirms that exact requested identity.
    const personaDefault = await resolveDefaultModelId(options.signal);
    if (personaDefault.id === options.modelDefinitionId) {
      return buildCloudModelCatalog({
        definitions,
        defaultModelId: personaDefault.id,
        policy,
        curationModels,
        owner: options?.owner,
      });
    }
  }
  if (!defaultModel.unavailable) return catalog;
  // Missing policy-reviewed identity is forbidden in an enforcing org. Pin
  // only an allowed catalog entry, never guess the unavailable persona model.
  const fallback = isModelBlockedByPolicy(undefined, policy, options?.owner)
    ? catalog.models[0]?.id
    : undefined;
  return {
    ...catalog,
    defaultModelUnavailable: true,
    ...(fallback === undefined ? {} : { defaultModelFallbackId: fallback }),
  };
}

/**
 * Load the catalog shown before an anonymous visitor has minted an account.
 *
 * LISTING IS UNRESTRICTED BY DESIGN — including for guests. Organization policy
 * is the only user-dependent catalog input, and a pre-mint visitor belongs to
 * no organization, so the empty policy below filters nothing.
 *
 * Do NOT "fix" this by narrowing it to the guest allowlist. This is the same
 * view the visitor keeps the moment they sign in, so narrowing it would hide
 * models a signed-in member is entitled to and make the picker lie about what
 * signing in buys. Guests see every row; SELECTION is what is gated, at the
 * four cloud-chat mutation routes, the fork, and the
 * `resolveEffectiveChatModelDefinitionId` read chokepoint — with the AI Credits
 * proxy gate (`isGuestAllowedModelId` in `gateway-forward.ts`) as the
 * independent backstop that holds even if every one of those is bypassed.
 *
 * The DEFAULT, unlike the listing, is the guest model (see
 * `withGuestDisplayDefault`). A signed-out send no longer mints a guest: it
 * saves the prompt and signs in to a real account (CAN-4769), which then
 * meets the AI Credits funding gate at Send.
 *
 * Keep this server-side: it reads Core and curation data but performs no
 * user-scoped lookup or write.
 */
async function loadCloudModelCatalogForAnonymousWithoutAccess(options?: {
  readonly signal?: AbortSignal;
}): Promise<CloudModelCatalogResponse> {
  const [definitions, defaultModel, curationModels] = await Promise.all([
    loadCoreModelDefinitionSnapshot(options),
    resolveDefaultModelId(options?.signal),
    loadCloudCurationModels(),
  ]);
  const personaCatalog = buildCloudModelCatalog({
    definitions,
    defaultModelId: defaultModel.id,
    policy: [],
    curationModels,
  });
  const catalog = withGuestDisplayDefault(personaCatalog, definitions);
  if (!defaultModel.unavailable) return catalog;
  // Same report as the signed-in loader, without its fallback pin: a pre-mint
  // visitor belongs to no ORGANIZATION, so the empty policy above blocks
  // nothing and there is no policy-allowed entry to pin in place of the
  // unresolved persona model. The guest allowlist is a separate, narrower rule
  // applied at selection time and does not belong in this listing projection.
  return { ...catalog, defaultModelUnavailable: true };
}

/** Purchase eligibility stays separate from policy/provider availability. */
export async function loadCloudModelCatalogForUser(
  userId: number,
  options: NonNullable<
    Parameters<typeof loadCloudModelCatalogForUserWithoutAccess>[1]
  > & {
    /**
     * The verified work owner the LLM proxy routes by; its AI gateway rows
     * follow it, not `owner`. `undefined` when the owner can't be verified.
     */
    readonly workOwner: VerifiedWorkOwner | undefined;
    /**
     * The person's own-key `byok/` rows. Server-side checks keep the default
     * (included); a client response passes its caller's opt-in, because an
     * older client would show a `byok/` row as an ordinary credits model.
     */
    readonly providerKeyModels?: boolean;
  },
): Promise<CloudModelCatalogResponse> {
  const catalog = await loadCloudModelCatalogForUserWithoutAccess(
    userId,
    options,
  );
  const access =
    options?.modelLibrary ??
    (await createModelLibraryAccessResolver({
      id: userId,
      isGuest: options?.guestDisplayDefault === true,
    })(options?.owner ?? { kind: 'personal' }));
  const withGateway = await withCloudGatewayModels(
    projectModelLibrary(catalog, access),
    userId,
    options.workOwner,
  );
  return options.providerKeyModels === false
    ? withGateway
    : withCloudProviderKeyModels(withGateway, userId, options.workOwner);
}
function projectModelLibrary(
  catalog: CloudModelCatalogResponse,
  access: ModelLibraryAccess,
): CloudModelCatalogResponse {
  return {
    ...catalog,
    modelLibrary: access,
    models: catalog.models.map((model) => ({
      ...model,
      libraryEligibility:
        access === 'unlocked' ||
        GUEST_ALLOWED_MODELS.some(
          (allowed) =>
            model.id === allowed.id ||
            model.id === allowed.gatewayId ||
            model.gatewayId === allowed.id ||
            model.gatewayId === allowed.gatewayId,
        )
          ? 'available'
          : 'locked',
    })),
  };
}

/**
 * The signed-out picker's projection: every row is selectable, so a visitor
 * explores the whole catalog with no lock cues, and the account and AI Credits
 * ask comes at Send (the sign-up handoff), not in the picker.
 *
 * `modelLibrary` still reports the real access value. Nothing claims the
 * library is unlocked; only the per-row eligibility stops pre-locking rows the
 * visitor can't act on yet. Server enforcement is unchanged: guest principals
 * stay pinned by `isGuestAllowedModelId` and the legacy anonymous pin.
 *
 * Only a viewer with NO session may receive this. A legacy anonymous session
 * can still send, and the server pins its model, so it must keep the locked
 * projection from `loadCloudModelCatalogForUser`.
 */
function projectAnonymousModelLibrary(
  catalog: CloudModelCatalogResponse,
  access: Exclude<ModelLibraryAccess, 'unlocked'>,
): CloudModelCatalogResponse {
  return {
    ...catalog,
    modelLibrary: access,
    models: catalog.models.map((model) => ({
      ...model,
      libraryEligibility: 'available',
    })),
  };
}

/** For a viewer with no session only; see `projectAnonymousModelLibrary`. */
export async function loadCloudModelCatalogForAnonymous(options?: {
  readonly signal?: AbortSignal;
}): Promise<CloudModelCatalogResponse> {
  const requiresPurchase = await isModelLibraryRequiresPurchaseForBrowserUser({
    email: 'anonymous-model-catalog',
  });
  return projectAnonymousModelLibrary(
    await loadCloudModelCatalogForAnonymousWithoutAccess(options),
    requiresPurchase ? 'needs_sign_in_then_purchase' : 'needs_sign_in',
  );
}
