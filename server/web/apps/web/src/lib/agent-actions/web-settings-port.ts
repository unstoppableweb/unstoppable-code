// ---------------------------------------------------------------------------
// The cloud chat settings port (CAN-6315): `settings.open` and the
// `settings.ai_gateway.*` actions for a cloud chat's agent.
//
// - `settings.open`: a cloud chat has no window to navigate, so the port
//   answers a link into web settings for the validated route
//   (`settingsRouteToPath` on the app's canonical origin), the same pages the
//   desktop Settings overlay hosts. Every shared settings route has a web
//   page, so none is refused as desktop-only; a page still applies its own
//   gates when the user opens it. Organization routes must name one of the
//   chat owner's current memberships, read from the request's account.
// - `settings.ai_gateway.get` reads the chat owner's Personal gateway, or an
//   organization's the action names explicitly, through the hosted gateway
//   service's own checks (the gateway settings gate, membership, owner or
//   admin). Personal is the owner's own organization, never one picked from
//   the membership list.
// - `connect` and `update` change account configuration. Desktop asks the
//   user to confirm both in its UI (the key prompt and the patch approval);
//   a cloud chat has no channel to show that confirmation, so they are
//   refused with `missing_capability` and nothing is changed (recorded
//   decision). The agent can give the user the AI gateway settings link.
// ---------------------------------------------------------------------------

import 'server-only';
import {
  AgentPortError,
  type AgentActionCall,
  type AgentJson,
  type AgentSettingsOpenResult,
  type AgentSettingsPort,
  type AiGatewayAction,
} from '@canopy/agent-actions';
import type { PersonalAiGatewayConfig } from '@canopy/protocol/model-gateway';
import {
  parseAiGatewayKind,
  type AiGatewayKind,
} from '@canopy/protocol/model-gateway/presets';
import {
  settingsRouteToPath,
  type SettingsRoute,
} from '@canopy/protocol/settings';
import { appCanonicalOrigin } from '@/lib/seo/site-origin';
import { TeamServiceError } from '@/lib/teams/team-permissions';
import type { WebAgentActionHost } from './host-context';

/** A gateway the hosted service returned, with the organization it is in. */
export interface WebGatewayRead {
  readonly organizationId: string;
  readonly gateway: PersonalAiGatewayConfig | null;
  /** Whether cloud chats use the Personal gateway. */
  readonly useInCloudChats: boolean;
  /** The preset a custom gateway URL belongs to. */
  readonly gatewayKind?: AiGatewayKind | null;
}

/** An organization's gateway, with the preset a custom URL belongs to. */
export type WebOrganizationGatewayRead = PersonalAiGatewayConfig & {
  readonly gatewayKind?: AiGatewayKind | null;
};

/**
 * The hosted gateway reads the port runs as the chat owner. Each throws the
 * hosted service's `TeamServiceError` when it refuses. The default runs the
 * web services; tests substitute fakes.
 */
export interface WebSettingsGatewayReads {
  /**
   * The owner's Personal gateway. `expectedOrganizationId`, when given, must
   * still be the owner's Personal organization (409 `stale_scope`).
   */
  readPersonal(
    userId: number,
    expectedOrganizationId: string | undefined,
  ): Promise<WebGatewayRead>;
  /** An organization's gateway, for an owner or admin of it. */
  readOrganization(
    userId: number,
    organizationId: string,
  ): Promise<WebOrganizationGatewayRead>;
}

export const webSettingsGatewayReads: WebSettingsGatewayReads = {
  readPersonal: async (userId, expectedOrganizationId) => {
    const {
      personalGatewayConfig,
      personalGatewayKind,
      personalGatewayUseInCloudChats,
      requireGatewaySettings,
      resolvePersonalGatewayScope,
    } = await import('@/lib/model-gateway/service');
    const { isAiGatewaySettingsAvailable } =
      await import('@/lib/model-gateway/settings-availability');
    await requireGatewaySettings(userId, isAiGatewaySettingsAvailable);
    const scope = await resolvePersonalGatewayScope(userId);
    if (
      expectedOrganizationId !== undefined &&
      scope.externalId !== expectedOrganizationId
    )
      throw new TeamServiceError(
        409,
        'Your Personal organization changed. Reload AI gateway settings.',
        { code: 'stale_scope' },
      );
    return {
      organizationId: scope.externalId,
      gateway: personalGatewayConfig(scope.externalId, scope.config),
      useInCloudChats: personalGatewayUseInCloudChats(scope.config),
      gatewayKind: personalGatewayKind(scope.config),
    };
  },
  readOrganization: async (userId, organizationId) => {
    const { authorizeGatewayConnection } =
      await import('@/lib/model-gateway/service');
    // The gateway gate, membership, and the owner or admin role, exactly as
    // desktop's read authorizes against the hosted service.
    await authorizeGatewayConnection(
      { id: userId },
      { kind: 'organization', organizationId },
      'read',
    );
    const { getOrganizationConfig } = await import('@/lib/teams/team-service');
    const config = await getOrganizationConfig({ id: userId }, organizationId);
    return {
      organizationId,
      displayName: config.modelGatewayDisplayName ?? null,
      baseUrl: config.modelGatewayBaseUrl,
      models: config.modelGatewayModels,
      enabled: config.enforceMemberModelGateway,
      onlyThisGateway: config.modelGatewayEnforced,
      promptCachePassthrough: config.modelGatewayPromptCachePassthrough,
      revision: config.modelGatewayRevision ?? 'absent',
      gatewayKind: parseAiGatewayKind(config.modelGatewayKind),
    };
  },
};

const GATEWAY_WRITE_REFUSAL =
  'Cloud chats cannot change an AI gateway: connecting or updating one needs a confirmation in Settings, which a cloud chat cannot show. Nothing was changed. Give the user the AI gateway settings link from settings.open instead.';

/**
 * The cloud settings port. `aiGateway` says whether the chat owner gets the
 * gateway actions (the hosted gateway settings flag, evaluated per request);
 * `origin` is the web app's canonical origin the links are built on.
 */
export function createWebSettingsPort(
  options: {
    readonly aiGateway?: boolean;
    readonly gateways?: WebSettingsGatewayReads;
    readonly origin?: () => string;
  } = {},
): AgentSettingsPort<WebAgentActionHost> {
  const gateways = options.gateways ?? webSettingsGatewayReads;
  const origin = options.origin ?? appCanonicalOrigin;
  return {
    open: (route, call) => Promise.resolve(openLink(route, call, origin())),
    aiGatewayEnabled: () => options.aiGateway === true,
    aiGateway: (action, call) => readGateway(action, call, gateways),
  };
}

function openLink(
  route: SettingsRoute,
  call: AgentActionCall<WebAgentActionHost>,
  origin: string,
): AgentSettingsOpenResult {
  const { user } = call.host;
  if (user.isAnonymous || user.isServiceAccount)
    return { status: 'rejected', reason: 'signed_out' };
  if (
    route.scope === 'organization' &&
    !user.organizationExternalIds.includes(route.organizationId)
  )
    return { status: 'rejected', reason: 'organization_not_member' };
  return {
    status: 'link',
    url: new URL(settingsRouteToPath(route), origin).toString(),
  };
}

async function readGateway(
  action: AiGatewayAction,
  call: AgentActionCall<WebAgentActionHost>,
  gateways: WebSettingsGatewayReads,
): Promise<AgentJson> {
  if (action.type !== 'settings.ai_gateway.get')
    throw new AgentPortError('missing_capability', GATEWAY_WRITE_REFUSAL);
  const userId = call.host.user.id;
  try {
    if (action.scope.kind === 'personal') {
      const read = await gateways.readPersonal(
        userId,
        'expectedOrganizationId' in action.scope
          ? action.scope.expectedOrganizationId
          : undefined,
      );
      return {
        ...gatewayJson(
          { kind: 'personal', expectedOrganizationId: read.organizationId },
          read.gateway,
          read.gatewayKind,
        ),
        useInCloudChats: read.useInCloudChats,
      };
    }
    const { organizationId } = action.scope;
    const gateway = await gateways.readOrganization(userId, organizationId);
    return gatewayJson(
      { kind: 'organization', organizationId },
      gateway,
      gateway.gatewayKind,
    );
  } catch (error) {
    throw gatewayReadError(error);
  }
}

/** The read as desktop returns it: `{scope, gateway}`, never a key. */
function gatewayJson(
  scope:
    | { kind: 'personal'; expectedOrganizationId: string }
    | { kind: 'organization'; organizationId: string },
  gateway: PersonalAiGatewayConfig | null,
  gatewayKind: AiGatewayKind | null | undefined,
): { [key: string]: AgentJson } {
  return {
    scope,
    ...(gateway !== null && gatewayKind ? { gatewayKind } : {}),
    gateway:
      gateway === null
        ? null
        : {
            organizationId: gateway.organizationId,
            displayName: gateway.displayName,
            baseUrl: gateway.baseUrl,
            models: gateway.models.map((model) => ({
              id: model.id,
              gatewayId: model.gatewayId,
              label: model.label,
              harness: model.harness,
              contextWindow: model.contextWindow,
              supportedThinkingLevels: [...model.supportedThinkingLevels],
              toolSchemaProfile: model.toolSchemaProfile,
            })),
            enabled: gateway.enabled,
            onlyThisGateway: gateway.onlyThisGateway,
            promptCachePassthrough: gateway.promptCachePassthrough,
            revision: gateway.revision,
          },
  };
}

/**
 * The hosted service's refusals as agent errors. Its messages are written
 * for the user and name no backend detail; anything else is generic.
 */
function gatewayReadError(error: unknown): AgentPortError {
  if (!(error instanceof TeamServiceError))
    return new AgentPortError(
      'execution_failed',
      'The AI gateway could not be read. Retry later.',
      true,
    );
  switch (error.status) {
    case 404:
      return new AgentPortError(
        'not_found',
        'That AI gateway is not available to this account.',
      );
    case 403:
      return new AgentPortError('invalid_target', error.message);
    case 409:
      return new AgentPortError(
        'stale_ui_state',
        'The Personal organization changed. Read Personal again without expectedOrganizationId.',
      );
    default:
      return new AgentPortError(
        'execution_failed',
        'The AI gateway could not be read. Retry later.',
        true,
      );
  }
}
