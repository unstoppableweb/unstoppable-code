import 'server-only';
import {
  AgentPortError,
  type AgentActionCall,
  type AgentJson,
  type AgentSettingsOpenResult,
  type AgentSettingsPort,
  type AiGatewayAction,
} from '@canopy/agent-actions';
import type {
  AiGatewayEntry,
  PersonalAiGatewayConfig,
} from '@canopy/protocol/model-gateway';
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

export interface WebGatewayRead {
  readonly organizationId: string;
  readonly gateway: PersonalAiGatewayConfig | null;
  readonly useInCloudChats: boolean;
  readonly gatewayKind?: AiGatewayKind | null;
  readonly gateways?: readonly AiGatewayEntry[];
}

export type WebOrganizationGatewayRead = PersonalAiGatewayConfig & {
  readonly gatewayKind?: AiGatewayKind | null;
  readonly gateways?: readonly AiGatewayEntry[];
};

export interface WebSettingsGatewayReads {
  readPersonal(
    userId: number,
    expectedOrganizationId: string | undefined,
  ): Promise<WebGatewayRead>;
  readOrganization(
    userId: number,
    organizationId: string,
  ): Promise<WebOrganizationGatewayRead>;
}

export const webSettingsGatewayReads: WebSettingsGatewayReads = {
  readPersonal: async (userId, expectedOrganizationId) => {
    const {
      personalAiGatewayRead,
      requireGatewaySettings,
      resolvePersonalGatewayScope,
    } = await import('@/lib/model-gateway/service');
    await requireGatewaySettings(userId);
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
    const read = personalAiGatewayRead(scope.externalId, scope.config);
    return {
      organizationId: scope.externalId,
      gateway: read.gateway,
      useInCloudChats: read.useInCloudChats,
      gatewayKind: read.gatewayKind,
      gateways: read.gateways,
    };
  },
  readOrganization: async (userId, organizationId) => {
    const { authorizeGatewayConnection } =
      await import('@/lib/model-gateway/service');
    await authorizeGatewayConnection(
      { id: userId },
      { kind: 'organization', organizationId },
      'read',
    );
    const { getOrganizationConfig } = await import('@/lib/teams/team-service');
    const { readOrganizationAiGateways } =
      await import('@/lib/model-gateway/gateway-list-service');
    const [config, list] = await Promise.all([
      getOrganizationConfig({ id: userId }, organizationId),
      readOrganizationAiGateways(organizationId),
    ]);
    return {
      gateways: list.gateways,
      organizationId,
      displayName: config.modelGatewayDisplayName ?? null,
      baseUrl: config.modelGatewayBaseUrl,
      models: config.modelGatewayModels,
      enabled:
        config.enforceMemberModelGateway && (list.gateways[0]?.enabled ?? true),
      onlyThisGateway: config.modelGatewayEnforced,
      promptCachePassthrough: config.modelGatewayPromptCachePassthrough,
      revision: config.modelGatewayRevision ?? 'absent',
      gatewayKind: parseAiGatewayKind(config.modelGatewayKind),
    };
  },
};

const GATEWAY_WRITE_REFUSAL =
  'Cloud chats cannot change an AI gateway: connecting or updating one needs a confirmation in Settings, which a cloud chat cannot show. Nothing was changed. Give the user the AI gateway settings link from settings.open instead.';

export function createWebSettingsPort(
  options: {
    readonly gateways?: WebSettingsGatewayReads;
    readonly origin?: () => string;
  } = {},
): AgentSettingsPort<WebAgentActionHost> {
  const gateways = options.gateways ?? webSettingsGatewayReads;
  const origin = options.origin ?? appCanonicalOrigin;
  return {
    open: (route, call) => Promise.resolve(openLink(route, call, origin())),
    aiGatewayEnabled: () => true,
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
          read.gateways,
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
      gateway.gateways,
    );
  } catch (error) {
    throw gatewayReadError(error);
  }
}

function modelJson(model: PersonalAiGatewayConfig['models'][number]): {
  [key: string]: AgentJson;
} {
  return {
    id: model.id,
    gatewayId: model.gatewayId,
    label: model.label,
    harness: model.harness,
    contextWindow: model.contextWindow,
    supportedThinkingLevels: [...model.supportedThinkingLevels],
    toolSchemaProfile: model.toolSchemaProfile,
  };
}

function gatewayJson(
  scope:
    | { kind: 'personal'; expectedOrganizationId: string }
    | { kind: 'organization'; organizationId: string },
  gateway: PersonalAiGatewayConfig | null,
  gatewayKind: AiGatewayKind | null | undefined,
  list: readonly AiGatewayEntry[] | undefined,
): { [key: string]: AgentJson } {
  return {
    scope,
    ...(gateway !== null && gatewayKind ? { gatewayKind } : {}),
    ...(list === undefined
      ? {}
      : {
          gateways: list.map((entry) => ({
            gatewayId: entry.gatewayId,
            displayName: entry.displayName,
            baseUrl: entry.baseUrl,
            kind: entry.kind,
            models: entry.models.map(modelJson),
            enabled: entry.enabled,
            isDefault: entry.isDefault,
            revision: entry.revision,
          })),
        }),
    gateway:
      gateway === null
        ? null
        : {
            organizationId: gateway.organizationId,
            displayName: gateway.displayName,
            baseUrl: gateway.baseUrl,
            models: gateway.models.map(modelJson),
            enabled: gateway.enabled,
            onlyThisGateway: gateway.onlyThisGateway,
            promptCachePassthrough: gateway.promptCachePassthrough,
            revision: gateway.revision,
          },
  };
}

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
