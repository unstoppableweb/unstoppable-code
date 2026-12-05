import {
  AI_GATEWAY_MODEL_CATALOG_MAX_MODELS,
  normalizeModelGatewayBaseUrl,
  type ModelGatewayModel,
} from '@canopy/protocol';
import {
  gatewayDisplayNameSchema,
  gatewayKindSchema,
} from '@canopy/protocol/model-gateway';
import { parseGatewayModels } from '@/lib/model-gateway/service';
import { accountRoute } from '@/lib/observability/api-route';
import { externalAgentsEnabledForBrowserUser } from '@/lib/external-agents/access';
import {
  getOrganizationConfig,
  updateOrganizationConfig,
} from '@/lib/teams/team-service';
import { parseJsonBody, teamErrorResponse } from '@/lib/teams/route-support';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import {
  isOrganizationRole,
  type EnforcedSyncScopes,
  type OrganizationRole,
} from '@/lib/teams/types';
import {
  isOrganizationExternalAgentAccessWire,
  type OrganizationExternalAgentAccessWire,
} from '@/lib/oauth-server/organization-reach';

interface RouteContext {
  params: Promise<{ orgId: string }>;
}

type ParsedEnforcedSync =
  | { ok: true; value: EnforcedSyncScopes | undefined }
  | { ok: false };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function readOptionalRole(body: unknown): OrganizationRole | undefined | null {
  if (!isRecord(body) || !('usageStatsMinRole' in body)) {
    return undefined;
  }
  const value = body.usageStatsMinRole;
  return typeof value === 'string' && isOrganizationRole(value) ? value : null;
}

function readOptionalExternalAgentAccess(
  body: unknown,
  enabled: boolean,
): OrganizationExternalAgentAccessWire | undefined | null {
  if (!enabled || !isRecord(body) || !('externalAgentAccess' in body)) {
    return undefined;
  }
  const value = body.externalAgentAccess;
  return isOrganizationExternalAgentAccessWire(value) ? value : null;
}

/** Reads the optional top-level `enforceMemberDataSharing` master switch. */
function readOptionalEnforceMemberDataSharing(
  body: unknown,
): boolean | undefined | null {
  if (!isRecord(body) || !('enforceMemberDataSharing' in body)) {
    return undefined;
  }
  const value = body.enforceMemberDataSharing;
  return typeof value === 'boolean' ? value : null;
}

function readOptionalBoolean(
  body: unknown,
  key: string,
): boolean | undefined | null {
  if (!isRecord(body) || !(key in body)) {
    return undefined;
  }
  return typeof body[key] === 'boolean' ? body[key] : null;
}

/** Member usage-data prohibitions, each an optional independent boolean. */
const MEMBER_USAGE_DATA_FIELDS = [
  'prohibitMemberProductAnalytics',
  'prohibitMemberErrorReports',
  'prohibitMemberSessionReplay',
  'prohibitMemberActiveUseSignal',
  'prohibitMemberFeatureFlagIdentity',
] as const;

/**
 * Upper bound on a stored model-id list. The reviewed snapshot is the whole
 * catalog the admin was shown, so the ceiling is the gateway catalog's own cap
 * plus room for the generated native-only pins; doubling it leaves headroom
 * without letting an arbitrary array through.
 *
 * Bounded on purpose: these columns ride every member's enforced-settings probe
 * (roughly every 20 minutes, per member), so an unbounded array written once by
 * one admin would be paid for continuously by the whole org.
 */
const MAX_MODEL_POLICY_IDS = AI_GATEWAY_MODEL_CATALOG_MAX_MODELS * 2;

/** Upper bound on a single model id; real gateway/native ids are far shorter. */
const MAX_MODEL_ID_LENGTH = 256;

function isBoundedModelId(id: unknown): id is string {
  return (
    typeof id === 'string' && id.length > 0 && id.length <= MAX_MODEL_ID_LENGTH
  );
}

function readOptionalModelIds(
  body: unknown,
  key: string,
): string[] | undefined | null {
  if (!isRecord(body) || !(key in body)) {
    return undefined;
  }
  const value = body[key];
  return Array.isArray(value) &&
    value.length <= MAX_MODEL_POLICY_IDS &&
    value.every(isBoundedModelId)
    ? [...new Set(value)]
    : null;
}

function readOptionalGatewayBaseUrl(
  body: unknown,
): string | null | undefined | false {
  if (!isRecord(body) || !('modelGatewayBaseUrl' in body)) return undefined;
  const value = body.modelGatewayBaseUrl;
  if (value === null) return null;
  return normalizeModelGatewayBaseUrl(value) ?? false;
}

function readOptionalGatewayModels(
  body: unknown,
): ModelGatewayModel[] | undefined | null {
  if (!isRecord(body) || !('modelGatewayModels' in body)) return undefined;
  return parseGatewayModels(body.modelGatewayModels);
}

/**
 * The prohibition-aware marker: does this body prove it came from a client that
 * knows `false` means "prohibited"?
 *
 * Single source of truth on purpose. Two places depend on this answer — how
 * `parseEnforcedSync` reads a `false`, and whether `updateOrganizationConfig`
 * may materialize unset scopes into prohibitions — and they must never drift
 * apart, because either one alone leaves the stale-bundle hole open.
 */
function isProhibitionAware(body: unknown): boolean {
  return isRecord(body) && 'enforceMemberDataSharing' in body;
}

/**
 * Reads one three-state scope field: `true` / `false` / `null` (unset).
 *
 * `prohibitionAware` gates how `false` is read — see {@link parseEnforcedSync}.
 */
function readScope(
  raw: Record<string, unknown>,
  key: keyof EnforcedSyncScopes,
  prohibitionAware: boolean,
): boolean | null | undefined {
  if (!(key in raw)) {
    // An OMITTED key means UNSET (member's choice), never `false` — `false` is
    // now a prohibition, so coercing a missing key would silently block a scope
    // the admin never touched.
    return null;
  }
  const value = raw[key];
  if (value === null) {
    return value;
  }
  if (typeof value === 'boolean') {
    // A pre-prohibition bundle's `false` meant "not required". Nothing on the
    // wire distinguishes it from a deliberate block, so without the marker the
    // `false` is downgraded to `null` (member's choice) — the one reading both
    // wire versions agree on.
    return value === false && !prohibitionAware ? null : value;
  }
  return undefined;
}

/**
 * Reads the optional `enforcedSync` object from the request body.
 *
 * - Absent (`enforcedSync` key omitted) ⇒ `{ ok: true, value: undefined }`,
 *   meaning "leave enforcement untouched".
 * - Present ⇒ a FULL replacement of all four scopes. Each scope field must be
 *   `true` (required), `false` (prohibited), or `null` (unset) when provided,
 *   and any omitted scope is treated as `null`. This is not a partial/merge
 *   update — send every scope you want configured on each call.
 *
 * The meaning of `false` CHANGED with this feature: it used to mean "not
 * required", it now means "prohibited". During a rolling deploy a stale admin
 * tab still sends the old three-boolean shape, and because the migration turned
 * `enforceMemberDataSharing` on for every org that was already requiring a
 * scope, reading those `false`s literally would prohibit scopes org-wide off a
 * single unrelated save. `enforceMemberDataSharing` is the marker that proves
 * the body came from a prohibition-aware client: the current bundle always
 * sends it alongside the scopes, and no older bundle ever sent it at all.
 */
function parseEnforcedSync(body: unknown): ParsedEnforcedSync {
  if (!isRecord(body) || !('enforcedSync' in body)) {
    return { ok: true, value: undefined };
  }
  const raw = body.enforcedSync;
  if (!isRecord(raw)) {
    return { ok: false };
  }
  const prohibitionAware = isProhibitionAware(body);
  const transcripts = readScope(raw, 'transcripts', prohibitionAware);
  const plans = readScope(raw, 'plans', prohibitionAware);
  const metadata = readScope(raw, 'metadata', prohibitionAware);
  const summaries = readScope(raw, 'summaries', prohibitionAware);
  if (
    transcripts === undefined ||
    plans === undefined ||
    metadata === undefined ||
    summaries === undefined
  ) {
    return { ok: false };
  }
  return { ok: true, value: { transcripts, plans, metadata, summaries } };
}

export const GET = accountRoute(
  'organizations/[orgId]/config',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const authResult = await getCurrentSessionUser(request);
    if (!authResult.ok) {
      return authResult.response;
    }
    const { orgId } = await params;
    try {
      const config = await getOrganizationConfig(authResult.user, orgId);
      const externalAgentsEnabled = await externalAgentsEnabledForBrowserUser(
        authResult.user,
      );
      const {
        externalAgentAccess,
        applicable,
        ...configWithoutExternalAgents
      } = config;
      return Response.json(
        externalAgentsEnabled
          ? { ...configWithoutExternalAgents, externalAgentAccess, applicable }
          : configWithoutExternalAgents,
      );
    } catch (error) {
      return teamErrorResponse(error);
    }
  },
);

export const PATCH = accountRoute(
  'organizations/[orgId]/config',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const authResult = await getCurrentSessionUser(request);
    if (!authResult.ok) {
      return authResult.response;
    }
    const parsed = await parseJsonBody(request);
    if (!parsed.ok) {
      return parsed.response;
    }

    const externalAgentsEnabled = await externalAgentsEnabledForBrowserUser(
      authResult.user,
    );
    const externalAgentAccess = readOptionalExternalAgentAccess(
      parsed.body,
      externalAgentsEnabled,
    );
    if (externalAgentAccess === null) {
      return jsonError(
        400,
        'externalAgentAccess must be allowed, read_only, or not_allowed',
      );
    }

    const usageStatsMinRole = readOptionalRole(parsed.body);
    if (usageStatsMinRole === null) {
      return jsonError(400, 'usageStatsMinRole must be a valid role');
    }

    const enforceMemberDataSharing = readOptionalEnforceMemberDataSharing(
      parsed.body,
    );
    if (enforceMemberDataSharing === null) {
      return jsonError(400, 'enforceMemberDataSharing must be a boolean');
    }
    const allowExternalContainerSharing = readOptionalBoolean(
      parsed.body,
      'allowExternalContainerSharing',
    );
    if (allowExternalContainerSharing === null) {
      return jsonError(400, 'allowExternalContainerSharing must be a boolean');
    }
    const allowPublicArtifactSharing = readOptionalBoolean(
      parsed.body,
      'allowPublicArtifactSharing',
    );
    if (allowPublicArtifactSharing === null) {
      return jsonError(400, 'allowPublicArtifactSharing must be a boolean');
    }
    const enforceMemberModelPolicy = readOptionalBoolean(
      parsed.body,
      'enforceMemberModelPolicy',
    );
    if (enforceMemberModelPolicy === null) {
      return jsonError(400, 'enforceMemberModelPolicy must be a boolean');
    }
    const enforceMemberModelGateway = readOptionalBoolean(
      parsed.body,
      'enforceMemberModelGateway',
    );
    const modelGatewayEnforced = readOptionalBoolean(
      parsed.body,
      'modelGatewayEnforced',
    );
    const modelGatewayPromptCachePassthrough = readOptionalBoolean(
      parsed.body,
      'modelGatewayPromptCachePassthrough',
    );
    if (
      enforceMemberModelGateway === null ||
      modelGatewayEnforced === null ||
      modelGatewayPromptCachePassthrough === null
    ) {
      return jsonError(400, 'model gateway switches must be booleans');
    }
    const modelGatewayBaseUrl = readOptionalGatewayBaseUrl(parsed.body);
    if (modelGatewayBaseUrl === false) {
      return jsonError(
        400,
        'modelGatewayBaseUrl must be an HTTPS URL without credentials, a query, or a fragment',
      );
    }
    const modelGatewayKind = gatewayKindSchema
      .nullable()
      .optional()
      .safeParse(
        isRecord(parsed.body) ? parsed.body.modelGatewayKind : undefined,
      );
    if (!modelGatewayKind.success)
      return jsonError(400, 'modelGatewayKind is not a known gateway.');
    const displayName = gatewayDisplayNameSchema
      .optional()
      .safeParse(
        isRecord(parsed.body) ? parsed.body.modelGatewayDisplayName : undefined,
      );
    if (!displayName.success)
      return jsonError(400, 'AI gateway name is too long.');
    const expectedRevision = isRecord(parsed.body)
      ? parsed.body.expectedModelGatewayRevision
      : undefined;
    if (
      expectedRevision !== undefined &&
      (typeof expectedRevision !== 'string' || expectedRevision.length > 128)
    )
      return jsonError(400, 'Invalid gateway revision.');
    const modelGatewayModels = readOptionalGatewayModels(parsed.body);
    if (modelGatewayModels === null) {
      return jsonError(400, 'modelGatewayModels is invalid or exceeds bounds');
    }
    const blockedModelIds = readOptionalModelIds(
      parsed.body,
      'blockedModelIds',
    );
    const reviewedModelIds = readOptionalModelIds(
      parsed.body,
      'reviewedModelIds',
    );
    if (blockedModelIds === null || reviewedModelIds === null) {
      return jsonError(400, 'model policy ids must be arrays of strings');
    }

    const enforcedSync = parseEnforcedSync(parsed.body);
    if (!enforcedSync.ok) {
      return jsonError(400, 'enforcedSync scopes must be booleans or null');
    }

    // Member usage data: each prohibition is an independent optional boolean.
    const usageData: Partial<
      Record<(typeof MEMBER_USAGE_DATA_FIELDS)[number], boolean>
    > = {};
    for (const field of MEMBER_USAGE_DATA_FIELDS) {
      const value = readOptionalBoolean(parsed.body, field);
      if (value === null) return jsonError(400, `${field} must be a boolean`);
      if (value !== undefined) usageData[field] = value;
    }

    const { orgId } = await params;
    try {
      const config = await updateOrganizationConfig(authResult.user, orgId, {
        usageStatsMinRole,
        allowExternalContainerSharing,
        allowPublicArtifactSharing,
        enforceMemberDataSharing,
        enforceMemberModelPolicy,
        blockedModelIds,
        reviewedModelIds,
        enforceMemberModelGateway,
        modelGatewayDisplayName: displayName.data,
        expectedModelGatewayRevision: expectedRevision,
        modelGatewayBaseUrl,
        modelGatewayKind: modelGatewayKind.data,
        modelGatewayModels,
        modelGatewayEnforced,
        modelGatewayPromptCachePassthrough,
        enforcedSync: enforcedSync.value,
        ...usageData,
        ...(externalAgentAccess !== undefined ? { externalAgentAccess } : {}),
        // Same marker `parseEnforcedSync` uses to decide how to read `false`.
        // The service needs it too: materializing unset scopes to `false` is
        // itself a prohibition write, so it must not run for a body that could
        // not have meant one.
        prohibitionAware: isProhibitionAware(parsed.body),
      });
      const {
        externalAgentAccess: responseExternalAgentAccess,
        applicable,
        ...configWithoutExternalAgents
      } = config;
      return Response.json(
        externalAgentsEnabled
          ? {
              ...configWithoutExternalAgents,
              externalAgentAccess: responseExternalAgentAccess,
              applicable,
            }
          : configWithoutExternalAgents,
      );
    } catch (error) {
      return teamErrorResponse(error);
    }
  },
);
