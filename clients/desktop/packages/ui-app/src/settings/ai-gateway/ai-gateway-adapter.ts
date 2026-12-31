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

/** One scope's gateway, as the server last confirmed it. */
export interface AiGatewayEditorConfig {
  readonly displayName: string | null;
  readonly baseUrl: string | null;
  /** The preset a custom URL belongs to, such as a self-hosted IBM Bob. */
  readonly gatewayKind: AiGatewayKind | null;
  readonly models: readonly ModelGatewayModel[];
  /** Personal: the gateway is on. Team: offered to members. */
  readonly enabled: boolean;
  /** Personal only mode, or the team's members requirement. */
  readonly onlyThisGateway: boolean;
  readonly revision: string;
  /** Personal: whether cloud chats use the gateway, as stored. */
  readonly useInCloudChats?: boolean;
  /** The gateway in the owner's list (CAN-10012); absent for the single editor. */
  readonly gatewayId?: string;
  /** False for a gateway other than the owner's default. */
  readonly isDefault?: boolean;
}

export interface AiGatewayEditorPatch {
  readonly displayName?: string | null;
  readonly baseUrl?: string | null;
  /**
   * Sent only when set: a server that predates kinds refuses the field, and
   * a new URL without one clears the stored kind.
   */
  readonly kind?: AiGatewayKind;
  readonly models?: readonly ModelGatewayModel[];
  readonly enabled?: boolean;
  readonly onlyThisGateway?: boolean;
  /** Personal only. */
  readonly useInCloudChats?: boolean;
}

export interface AiGatewayConnectInput {
  readonly baseUrl: string;
  /** The preset chosen in setup; a custom Bob URL needs it to be probed. */
  readonly kind?: AiGatewayKind;
  /** Omitted to reuse this device's stored key for the same endpoint. */
  readonly apiKey?: string;
  /** The gateway in the owner's list the key is for; omitted is the default. */
  readonly gatewayId?: string;
  /** `false` probes without keeping the key, for a gateway not added yet. */
  readonly saveKey?: boolean;
}

/** The fields one gateway in an owner's list takes. */
export interface AiGatewayListFields {
  readonly displayName?: string | null;
  readonly baseUrl?: string;
  readonly kind?: AiGatewayKind;
  readonly models?: readonly ModelGatewayModel[];
  readonly enabled?: boolean;
}

/** The owner-level switches every gateway of the owner shares. */
export interface AiGatewayOwnerPatch {
  readonly onlyThisGateway?: boolean;
  /** Personal only. */
  readonly useInCloudChats?: boolean;
  /** Organization only: Offer to members. */
  readonly offeredToMembers?: boolean;
}

/**
 * An owner's list of gateways (CAN-10012). Each write answers with the whole
 * list as the server stored it, the default first.
 */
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
  /** A real delete, with this gateway's cloud chats keys. */
  remove(gatewayId: string, expectedRevision: string): Promise<AiGatewayList>;
  makeDefault(
    gatewayId: string,
    expectedListRevision: string,
  ): Promise<AiGatewayList>;
  /** Change owner-level switches through the default's single-gateway write. */
  saveOwner(patch: AiGatewayOwnerPatch): Promise<AiGatewayList>;
}

/**
 * Load, connect and save for one scope. Shared gateway UI talks only to this,
 * so Personal and organization gateways render the same components.
 */
export interface AiGatewayEditorAdapter {
  readonly scope: 'personal' | 'organization';
  /** The organization the gateway, its model IDs and its key belong to. */
  readonly organizationId: string;
  /** The label when the gateway has no name; `null` uses its hostname. */
  readonly fallbackName: string | null;
  connect(input: AiGatewayConnectInput): Promise<AiGatewayConnectionResult>;
  save(
    patch: AiGatewayEditorPatch,
    expectedRevision: string,
  ): Promise<AiGatewayEditorConfig>;
  /** The owner's gateway list, where the server keeps one. */
  readonly list: AiGatewayListPort;
  /**
   * Every other gateway's model IDs, which a new model's ID must not reuse
   * (IDs are unique across the owner's gateways). Empty for the single editor.
   */
  readonly reservedModelIds?: readonly string[];
}

/**
 * A host that keeps no key on the device also saves a key typed to connect
 * as the member's cloud chats key. Best effort: a refusal, or cloud keys off
 * (404), leaves Cloud chats showing its own not-saved state.
 */
export async function keepKeyForCloudChats(
  client: AccountOrganizationSettingsClient,
  organizationId: string,
  apiKey: string,
  /** The gateway the key connected to; the server refuses if another is stored. */
  expectedBaseUrl: string,
  /** Its id in the owner's list, since two gateways can share a URL. */
  expectedGatewayId?: string,
): Promise<void> {
  try {
    await client.write('organization.settings.ai-gateway.cloud-key.save', {
      organizationId,
      apiKey,
      expectedBaseUrl,
      ...(expectedGatewayId ? { expectedGatewayId } : {}),
    });
  } catch {
    // Silent on purpose: the section below reports the key's state.
  }
}

/**
 * Removes the gateway: no endpoint, no models, switches off. The name goes
 * too, or setup would offer the removed gateway again.
 */
export const CLEARED_GATEWAY_PATCH: AiGatewayEditorPatch = {
  enabled: false,
  onlyThisGateway: false,
  baseUrl: null,
  models: [],
  displayName: null,
};

/** The revision a scope without a stored gateway reports. */
export const ABSENT_GATEWAY_REVISION = 'absent';

/** Display name, then the organization name or hostname. */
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

/** `useInCloudChats` is the stored value; a host without cloud chats omits it. */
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

/** One list entry as the editor's config. */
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

/** Models with their thinking levels copied, as the strict wire wants them. */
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
          // Owner-level switches live with the default's single-gateway
          // write, which checks the default's revision.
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
          // Offer to members lives on the organization's policy write, which
          // checks the default's revision.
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
