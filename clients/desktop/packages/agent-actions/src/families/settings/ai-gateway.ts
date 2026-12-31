import {
  MODEL_GATEWAY_MAX_DISPLAY_NAME_LENGTH,
  MODEL_GATEWAY_MAX_MODELS,
  MODEL_GATEWAY_MAX_ID_LENGTH,
  MODEL_GATEWAY_MAX_LABEL_LENGTH,
} from '@canopy/protocol/canopy-server';
import { AI_GATEWAY_THINKING_LEVELS } from '@canopy/protocol/ai-gateway-models';
import { z } from 'zod';
import {
  gatewayScopeSchema,
  gatewayModelsSchema,
  gatewayBaseUrlSchema,
  gatewayDisplayNameSchema,
  gatewayKindSchema,
} from '@canopy/protocol/model-gateway';
import {
  AI_GATEWAY_KINDS,
  AI_GATEWAY_PRESETS,
} from '@canopy/protocol/model-gateway/presets';
import type { AgentActionCatalogEntry } from '../../catalog/types';
import type { AgentActionFamilyJsonSchema } from '../../surface/family';

const KNOWN_GATEWAYS = AI_GATEWAY_PRESETS.flatMap((preset) =>
  preset.baseUrl === null ? [] : [`${preset.name} ${preset.baseUrl}`],
).join(', ');
const GATEWAY_KIND_HELP = `Set gatewayKind ${AI_GATEWAY_KINDS.map((kind) => `"${kind}"`).join(' or ')} for that gateway at a self-hosted or custom URL; omit it for any other gateway.`;

export const AI_GATEWAY_ACTION_TYPES = [
  'settings.ai_gateway.get',
  'settings.ai_gateway.connect',
  'settings.ai_gateway.update',
] as const;
const readScope = z.union([
  gatewayScopeSchema,
  z.strictObject({ kind: z.literal('personal') }),
]);
const patchSchema = z
  .strictObject({
    displayName: gatewayDisplayNameSchema.optional(),
    baseUrl: gatewayBaseUrlSchema.nullable().optional(),
    gatewayKind: gatewayKindSchema.nullable().optional(),
    models: gatewayModelsSchema.optional(),
    enabled: z.boolean().optional(),
    onlyThisGateway: z.boolean().optional(),
    promptCachePassthrough: z.boolean().optional(),
    useInCloudChats: z.boolean().optional(),
    useOnThisComputer: z.boolean().optional(),
    addDiscovered: z.literal(true).optional(),
    makeDefault: z.literal(true).optional(),
  })
  .refine(
    (patch) => patch.models === undefined || patch.addDiscovered === undefined,
    'Use explicit models or discovery, not both.',
  );
/** Owner-level switches: they apply to every gateway, so never take a gatewayId. */
const OWNER_LEVEL_FIELDS = [
  'onlyThisGateway',
  'promptCachePassthrough',
  'useInCloudChats',
  'useOnThisComputer',
] as const;
export const aiGatewayActionSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('settings.ai_gateway.get'),
    scope: readScope,
  }),
  z
    .strictObject({
      type: z.literal('settings.ai_gateway.connect'),
      scope: gatewayScopeSchema,
      baseUrl: gatewayBaseUrlSchema,
      gatewayKind: gatewayKindSchema.optional(),
      /** One of the owner's gateways from get; omitted means the default. */
      gatewayId: z.uuid().optional(),
      /** Connect a gateway to add beside the existing ones. */
      newGateway: z.literal(true).optional(),
    })
    .refine(
      (action) => action.gatewayId === undefined || action.newGateway !== true,
      'Name an existing gateway or a new one, not both.',
    ),
  z
    .strictObject({
      type: z.literal('settings.ai_gateway.update'),
      scope: gatewayScopeSchema,
      expectedRevision: z.string().min(1).max(128),
      patch: patchSchema,
      discoveryId: z.uuid().optional(),
      /** One of the owner's gateways from get; omitted means the default. */
      gatewayId: z.uuid().optional(),
      /** Add a gateway from a newGateway connect's discovery. */
      newGateway: z.literal(true).optional(),
    })
    .refine(
      (action) => action.gatewayId === undefined || action.newGateway !== true,
      'Name an existing gateway or a new one, not both.',
    )
    .refine(
      (action) =>
        (action.gatewayId === undefined && action.newGateway !== true) ||
        OWNER_LEVEL_FIELDS.every((field) => action.patch[field] === undefined),
      'Where gateways are used and "Use only my AI gateways" apply to every gateway: update them without gatewayId.',
    )
    .refine(
      (action) =>
        action.patch.makeDefault === undefined ||
        action.gatewayId !== undefined,
      'Making a gateway the default needs its gatewayId.',
    )
    .refine(
      (action) =>
        action.newGateway !== true || action.discoveryId !== undefined,
      'A new gateway needs the discoveryId of a newGateway connect.',
    )
    .refine(
      (action) =>
        action.patch.addDiscovered !== true || action.discoveryId !== undefined,
      'Discovery ID is required.',
    )
    .refine(
      (action) =>
        action.scope.kind === 'personal' ||
        (action.patch.useInCloudChats === undefined &&
          action.patch.useOnThisComputer === undefined),
      'Choosing where the gateway is used applies to the Personal gateway only.',
    ),
]);
export type AiGatewayAction = z.output<typeof aiGatewayActionSchema>;
export const aiGatewayActionCatalog: readonly AgentActionCatalogEntry[] =
  AI_GATEWAY_ACTION_TYPES.map((type) => ({
    type,
    category: 'settings',
    summary:
      type === 'settings.ai_gateway.get'
        ? 'Read AI gateway configuration without credentials.'
        : type === 'settings.ai_gateway.connect'
          ? 'Connect an AI gateway with a secure API key approval and discover its models.'
          : 'Add, update, remove or make default an AI gateway after a separate approval of the actual configuration patch.',
    fields: [
      {
        name: 'scope',
        type: 'object',
        required: true,
        description:
          'Personal, or an explicit organization ID. Read Personal first to resolve its expectedOrganizationId.',
      },
      ...(type.endsWith('.connect')
        ? [
            {
              name: 'baseUrl',
              type: 'string',
              required: true,
              description: `HTTPS gateway endpoint. Known gateways: ${KNOWN_GATEWAYS}. Never supply an API key in tool arguments.`,
            },
            {
              name: 'gatewayKind',
              type: 'string',
              required: false,
              description: GATEWAY_KIND_HELP,
            },
          ]
        : []),
      ...(type.endsWith('.get')
        ? []
        : [
            {
              name: 'gatewayId',
              type: 'string',
              required: false,
              description:
                "One of the owner's gateways, from get's gateways list. Omitted means the default gateway. Two gateways can share a URL, so name the one you mean.",
            },
            {
              name: 'newGateway',
              type: 'boolean',
              required: false,
              description: type.endsWith('.connect')
                ? 'true to connect a gateway to add beside the existing ones; its key is kept once update adds it.'
                : 'true to add the gateway a newGateway connect discovered; expectedRevision is the list revision from get.',
            },
          ]),
      ...(type.endsWith('.update')
        ? [
            {
              name: 'expectedRevision',
              type: 'string',
              required: true,
              description:
                "Revision from get: the gateway's own revision with gatewayId, the list revision with newGateway or makeDefault, otherwise the default's, or absent for a new configuration.",
            },
            {
              name: 'patch',
              type: 'object',
              required: true,
              description:
                'Gateway fields only. Use models or addDiscovered:true with discoveryId. Save baseUrl with the gatewayKind connect used; a new baseUrl without one clears it. With gatewayId, baseUrl:null removes that gateway and makeDefault:true makes it the default. Owner-level, without gatewayId: onlyThisGateway and promptCachePassthrough, and Personal only useInCloudChats (saved on the account) and useOnThisComputer (saved on this desktop only), which choose where the gateways are used; both default to true, and onlyThisGateway keeps both on.',
            },
            {
              name: 'discoveryId',
              type: 'string',
              required: false,
              description:
                'Expiring ID returned by connect, bound to account, scope, endpoint and session.',
            },
          ]
        : []),
    ],
    example: type.endsWith('.get')
      ? { type, scope: { kind: 'personal' } }
      : type.endsWith('.connect')
        ? {
            type,
            scope: {
              kind: 'personal',
              expectedOrganizationId: '11111111-1111-4111-8111-111111111111',
            },
            baseUrl: 'https://gateway.example',
          }
        : {
            type,
            scope: {
              kind: 'organization',
              organizationId: '11111111-1111-4111-8111-111111111111',
            },
            expectedRevision: 'absent',
            patch: { enabled: false },
          },
    keywords: ['AI gateway', 'models', 'connect', 'personal', 'settings'],
    notes: [
      'API keys are collected through the secure approval prompt, never chat or action payloads.',
      'Cloud chats read gateways but cannot connect or update one: a change needs a confirmation in the Settings UI, so it is refused with missing_capability. Give the user the settings.open link to the AI gateway page instead.',
      'A Personal get returns useInCloudChats beside gateway, and on desktop also useOnThisComputer for that computer.',
      'A get returns gatewayKind beside gateway when the gateway is a known kind at a custom URL, such as a self-hosted IBM Bob.',
      'Where the server lists several gateways per owner, get also returns gateways (the default first, each with gatewayId and revision) and listRevision; gateway stays the default.',
    ],
  }));
export const aiGatewayDispatchJsonSchema: AgentActionFamilyJsonSchema = {
  properties: {
    scope: {
      type: 'object',
      properties: {
        kind: { enum: ['personal', 'organization'] },
        organizationId: { type: 'string' },
        expectedOrganizationId: { type: 'string' },
      },
      required: ['kind'],
      additionalProperties: false,
    },
    baseUrl: { type: 'string' },
    gatewayKind: { enum: [...AI_GATEWAY_KINDS] },
    expectedRevision: { type: 'string' },
    discoveryId: { type: 'string' },
    gatewayId: { type: 'string' },
    newGateway: { const: true },
    patch: {
      type: 'object',
      properties: {
        displayName: {
          type: ['string', 'null'],
          maxLength: MODEL_GATEWAY_MAX_DISPLAY_NAME_LENGTH,
        },
        baseUrl: { type: ['string', 'null'] },
        gatewayKind: { enum: [...AI_GATEWAY_KINDS, null] },
        models: {
          type: 'array',
          maxItems: MODEL_GATEWAY_MAX_MODELS,
          items: {
            type: 'object',
            properties: {
              id: {
                type: 'string',
                minLength: 1,
                maxLength: MODEL_GATEWAY_MAX_ID_LENGTH,
              },
              gatewayId: {
                type: 'string',
                minLength: 1,
                maxLength: MODEL_GATEWAY_MAX_ID_LENGTH,
              },
              label: {
                type: 'string',
                minLength: 1,
                maxLength: MODEL_GATEWAY_MAX_LABEL_LENGTH,
              },
              harness: { enum: ['claude', 'codex'] },
              contextWindow: {
                type: 'integer',
                minimum: 1,
                maximum: Number.MAX_SAFE_INTEGER,
              },
              supportedThinkingLevels: {
                type: 'array',
                uniqueItems: true,
                items: { enum: [...AI_GATEWAY_THINKING_LEVELS] },
              },
              toolSchemaProfile: { enum: ['standard', 'flat'] },
            },
            required: [
              'id',
              'gatewayId',
              'label',
              'harness',
              'contextWindow',
              'supportedThinkingLevels',
              'toolSchemaProfile',
            ],
            additionalProperties: false,
          },
        },
        enabled: { type: 'boolean' },
        onlyThisGateway: { type: 'boolean' },
        promptCachePassthrough: { type: 'boolean' },
        useInCloudChats: { type: 'boolean' },
        useOnThisComputer: { type: 'boolean' },
        addDiscovered: { const: true },
        makeDefault: { const: true },
      },
      additionalProperties: false,
    },
  },
  allOf: AI_GATEWAY_ACTION_TYPES.map((type) => ({
    if: { properties: { type: { const: type } }, required: ['type'] },
    then: {
      required: type.endsWith('.connect')
        ? ['scope', 'baseUrl']
        : type.endsWith('.update')
          ? ['scope', 'expectedRevision', 'patch']
          : ['scope'],
    },
  })),
};
