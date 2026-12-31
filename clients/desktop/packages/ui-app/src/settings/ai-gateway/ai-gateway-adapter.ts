import { useMemo } from 'react';
import type { ModelGatewayModel } from '@canopy/protocol';
import type { AccountOrganizationSettingsClient } from '@canopy/app-core/settings';
import type {
  AiGatewayEntry,
  AiGatewayList,
  PersonalAiGatewayConfig,
} from '@canopy/protocol/model-gateway';
import {
  gatewayHostname,
  type AiGatewayConnectionResult,
} from '@canopy/protocol/model-gateway/discovery';
import {
  parseAiGatewayKind,
  type AiGatewayKind,
} from '@canopy/protocol/model-gateway/presets';
import type { OrganizationConfigDetail } from '@canopy/protocol/settings/organization';
import {
  connectOrganizationAiGateway,
  getOrganizationConfig,
  updateAiGatewayConfig,
} from '../organization/team-api';

export interface AiGatewayEditorConfig {
  readonly displayName: string | null;
  readonly baseUrl: string | null;
  readonly gatewayKind: AiGatewayKind | null;
  readonly models: readonly ModelGatewayModel[];
  readonly enabled: boolean;
  readonly onlyThisGateway: boolean;
  readonly revision: string;
  readonly useInCloudChats?: boolean;
  readonly gatewayId?: string;
  readonly isDefault?: boolean;
}

export interface AiGatewayEditorPatch {
  readonly displayName?: string | null;
  readonly baseUrl?: string | null;
  readonly kind?: AiGatewayKind;
  readonly models?: readonly ModelGatewayModel[];
  readonly enabled?: boolean;
  readonly onlyThisGateway?: boolean;
  readonly useInCloudChats?: boolean;
}

export interface AiGatewayConnectInput {
  readonly baseUrl: string;
  readonly kind?: AiGatewayKind;
  readonly apiKey?: string;
  readonly gatewayId?: string;
  readonly saveKey?: boolean;
}

export interface AiGatewayListFields {
  readonly displayName?: string | null;
  readonly baseUrl?: string;
  readonly kind?: AiGatewayKind;
  readonly models?: readonly ModelGatewayModel[];
  readonly enabled?: boolean;
}

export interface AiGatewayOwnerPatch {
  readonly onlyThisGateway?: boolean;
  readonly useInCloudChats?: boolean;
  readonly offeredToMembers?: boolean;
}

export interface AiGatewayListPort {
  read(): Promise<AiGatewayList>;
  create(
    fields: AiGatewayListFields & {
      readonly baseUrl: string;
      readonly models: readonly ModelGatewayModel[];
    },
    expectedListRevision: string,
  ): Promise<AiGatewayList>;
  update(
    gatewayId: string,
    fields: AiGatewayListFields,
    expectedRevision: string,
  ): Promise<AiGatewayList>;
  remove(gatewayId: string, expectedRevision: string): Promise<AiGatewayList>;
  makeDefault(
    gatewayId: string,
    expectedListRevision: string,
  ): Promise<AiGatewayList>;
  saveOwner(patch: AiGatewayOwnerPatch): Promise<AiGatewayList>;
}

export interface AiGatewayEditorAdapter {
  readonly scope: 'personal' | 'organization';
  readonly organizationId: string;
  readonly fallbackName: string | null;
  connect(input: AiGatewayConnectInput): Promise<AiGatewayConnectionResult>;
  save(
    patch: AiGatewayEditorPatch,
    expectedRevision: string,
  ): Promise<AiGatewayEditorConfig>;
  readonly list: AiGatewayListPort;
  readonly reservedModelIds?: readonly string[];
}

export async function keepKeyForCloudChats(
  client: AccountOrganizationSettingsClient,
  organizationId: string,
  apiKey: string,
  expectedBaseUrl: string,
  expectedGatewayId?: string,
): Promise<void> {
  try {
    await client.write('organization.settings.ai-gateway.cloud-key.save', {
      organizationId,
      apiKey,
      expectedBaseUrl,
      ...(expectedGatewayId ? { expectedGatewayId } : {}),
    });
  } catch {}
}

export const CLEARED_GATEWAY_PATCH: AiGatewayEditorPatch = {
  enabled: false,
  onlyThisGateway: false,
  baseUrl: null,
  models: [],
  displayName: null,
};

export const ABSENT_GATEWAY_REVISION = 'absent';

export function aiGatewayLabel(
  config: Pick<AiGatewayEditorConfig, 'displayName' | 'baseUrl'>,
  fallbackName: string | null,
): string {
  if (config.displayName) return config.displayName;
  if (fallbackName) return fallbackName;
  return config.baseUrl ? gatewayHostname(config.baseUrl) : '';
}

function personalEditorConfig(
  gateway: PersonalAiGatewayConfig,
  useInCloudChats: boolean,
  gatewayKind: AiGatewayKind | null,
): AiGatewayEditorConfig {
  return {
    displayName: gateway.displayName,
    baseUrl: gateway.baseUrl,
    gatewayKind,
    models: gateway.models,
    enabled: gateway.enabled,
    onlyThisGateway: gateway.onlyThisGateway,
    revision: gateway.revision,
    useInCloudChats,
  };
}

export function personalGatewayEditorConfig(
  gateway: PersonalAiGatewayConfig | null,
  useInCloudChats = true,
  gatewayKind: AiGatewayKind | null = null,
): AiGatewayEditorConfig | null {
  return gateway === null
    ? null
    : personalEditorConfig(gateway, useInCloudChats, gatewayKind);
}

export function organizationGatewayEditorConfig(
  config: OrganizationConfigDetail,
): AiGatewayEditorConfig {
  return {
    displayName: config.modelGatewayDisplayName ?? null,
    baseUrl: config.modelGatewayBaseUrl,
    gatewayKind: parseAiGatewayKind(config.modelGatewayKind),
    models: config.modelGatewayModels,
    enabled: config.enforceMemberModelGateway,
    onlyThisGateway: config.modelGatewayEnforced,
    revision: config.modelGatewayRevision ?? '',
  };
}

export function listEntryEditorConfig(
  list: AiGatewayList,
  entry: AiGatewayEntry,
): AiGatewayEditorConfig {
  return {
    displayName: entry.displayName,
    baseUrl: entry.baseUrl,
    gatewayKind: entry.kind,
    models: entry.models,
    enabled: entry.enabled,
    onlyThisGateway: list.onlyThisGateway,
    revision: entry.revision,
    gatewayId: entry.gatewayId,
    isDefault: entry.isDefault,
    ...(list.useInCloudChats === undefined
      ? {}
      : { useInCloudChats: list.useInCloudChats }),
  };
}

function wireModels(models: readonly ModelGatewayModel[]): ModelGatewayModel[] {
  return models.map((model) => ({
    ...model,
    supportedThinkingLevels: [...model.supportedThinkingLevels],
  }));
}

function wireFields(fields: AiGatewayListFields): {
  displayName?: string | null;
  baseUrl?: string;
  kind?: AiGatewayKind;
  models?: ModelGatewayModel[];
  enabled?: boolean;
} {
  const { models, ...rest } = fields;
  return {
    ...rest,
    ...(models === undefined ? {} : { models: wireModels(models) }),
  };
}

export function usePersonalAiGatewayAdapter(
  client: AccountOrganizationSettingsClient,
  organizationId: string,
): AiGatewayEditorAdapter {
  return useMemo(
    () => ({
      scope: 'personal',
      organizationId,
      fallbackName: null,
      connect: (input) =>
        client.write('account.settings.ai-gateway.connect', {
          ...input,
          expectedOrganizationId: organizationId,
        }),
      list: {
        read: () => client.read('account.settings.ai-gateways.list', {}),
        create: ({ baseUrl, models, ...fields }, expectedListRevision) =>
          client.write('account.settings.ai-gateways.create', {
            expectedOrganizationId: organizationId,
            expectedListRevision,
            ...wireFields(fields),
            baseUrl,
            models: wireModels(models),
          }),
        update: (gatewayId, fields, expectedRevision) =>
          client.write('account.settings.ai-gateways.update', {
            expectedOrganizationId: organizationId,
            gatewayId,
            expectedRevision,
            ...wireFields(fields),
          }),
        remove: (gatewayId, expectedRevision) =>
          client.write('account.settings.ai-gateways.remove', {
            expectedOrganizationId: organizationId,
            gatewayId,
            expectedRevision,
          }),
        makeDefault: (gatewayId, expectedListRevision) =>
          client.write('account.settings.ai-gateways.make-default', {
            expectedOrganizationId: organizationId,
            gatewayId,
            expectedListRevision,
          }),
        saveOwner: async ({ onlyThisGateway, useInCloudChats }) => {
          const { gateway } = await client.read(
            'account.settings.ai-gateway.read',
            {},
          );
          await client.write('account.settings.ai-gateway.update', {
            expectedOrganizationId: organizationId,
            expectedRevision: gateway?.revision ?? ABSENT_GATEWAY_REVISION,
            ...(onlyThisGateway === undefined ? {} : { onlyThisGateway }),
            ...(useInCloudChats === undefined ? {} : { useInCloudChats }),
          });
          return client.read('account.settings.ai-gateways.list', {});
        },
      },
      save: async ({ models, ...fields }, expectedRevision) => {
        const { gateway, useInCloudChats, gatewayKind } = await client.write(
          'account.settings.ai-gateway.update',
          {
            expectedOrganizationId: organizationId,
            expectedRevision,
            ...fields,
            ...(models === undefined
              ? {}
              : {
                  models: models.map((model) => ({
                    ...model,
                    supportedThinkingLevels: [...model.supportedThinkingLevels],
                  })),
                }),
          },
        );
        return personalEditorConfig(gateway, useInCloudChats, gatewayKind);
      },
    }),
    [client, organizationId],
  );
}

export function useOrganizationAiGatewayAdapter(
  client: AccountOrganizationSettingsClient,
  organizationId: string,
  organizationName: string,
): AiGatewayEditorAdapter {
  return useMemo(
    () => ({
      scope: 'organization',
      organizationId,
      fallbackName: organizationName,
      connect: (input) =>
        connectOrganizationAiGateway(client, organizationId, input),
      list: {
        read: () =>
          client.read('organization.settings.ai-gateways.list', {
            organizationId,
          }),
        create: ({ baseUrl, models, ...fields }, expectedListRevision) =>
          client.write('organization.settings.ai-gateways.create', {
            organizationId,
            expectedListRevision,
            ...wireFields(fields),
            baseUrl,
            models: wireModels(models),
          }),
        update: (gatewayId, fields, expectedRevision) =>
          client.write('organization.settings.ai-gateways.update', {
            organizationId,
            gatewayId,
            expectedRevision,
            ...wireFields(fields),
          }),
        remove: (gatewayId, expectedRevision) =>
          client.write('organization.settings.ai-gateways.remove', {
            organizationId,
            gatewayId,
            expectedRevision,
          }),
        makeDefault: (gatewayId, expectedListRevision) =>
          client.write('organization.settings.ai-gateways.make-default', {
            organizationId,
            gatewayId,
            expectedListRevision,
          }),
        saveOwner: async ({ onlyThisGateway, offeredToMembers }) => {
          const config = await getOrganizationConfig(client, organizationId);
          await updateAiGatewayConfig(client, organizationId, {
            ...(config.modelGatewayRevision
              ? { expectedModelGatewayRevision: config.modelGatewayRevision }
              : {}),
            ...(offeredToMembers === undefined
              ? {}
              : { enforceMemberModelGateway: offeredToMembers }),
            ...(onlyThisGateway === undefined
              ? {}
              : { modelGatewayEnforced: onlyThisGateway }),
          });
          return client.read('organization.settings.ai-gateways.list', {
            organizationId,
          });
        },
      },
      save: async (patch, expectedRevision) =>
        organizationGatewayEditorConfig(
          await updateAiGatewayConfig(client, organizationId, {
            ...(expectedRevision
              ? { expectedModelGatewayRevision: expectedRevision }
              : {}),
            ...(patch.displayName !== undefined
              ? { modelGatewayDisplayName: patch.displayName }
              : {}),
            ...(patch.baseUrl !== undefined
              ? { modelGatewayBaseUrl: patch.baseUrl }
              : {}),
            ...(patch.kind !== undefined
              ? { modelGatewayKind: patch.kind }
              : {}),
            ...(patch.models !== undefined
              ? { modelGatewayModels: patch.models }
              : {}),
            ...(patch.enabled !== undefined
              ? { enforceMemberModelGateway: patch.enabled }
              : {}),
            ...(patch.onlyThisGateway !== undefined
              ? { modelGatewayEnforced: patch.onlyThisGateway }
              : {}),
          }),
        ),
    }),
    [client, organizationId, organizationName],
  );
}
