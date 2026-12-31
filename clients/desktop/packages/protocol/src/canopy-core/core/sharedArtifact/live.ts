import { z } from 'zod';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../../definitions';
import { CanopyRequestMetadataSchema } from '../../common';
import {
  inherentOperationErrorSchema,
  keyedOperationErrorSchema,
} from '../shared';
import {
  MAX_LIVE_ARTIFACT_SHARE_DOMAIN_LENGTH,
  MAX_SHARED_ARTIFACT_TITLE_LENGTH,
} from '../../../shared-artifacts';
import {
  LIVE_ARTIFACT_ERROR_CODES,
  LiveArtifactDeviceIdSchema,
  LiveArtifactPortSchema,
  LiveArtifactSchema,
  LiveArtifactSourceSchema,
  SHARED_ARTIFACT_ERROR_CODES,
  SharedArtifactAudienceInputSchema,
} from './operations';

const title = z.string().trim().min(1).max(MAX_SHARED_ARTIFACT_TITLE_LENGTH);
const isoInstant = z.iso.datetime({ offset: true });
const keyedMeta = {
  _meta: CanopyRequestMetadataSchema.extend({
    idempotencyKey: z.string().min(1).max(512),
  }),
};

export const LiveArtifactConnectorSchema = z.strictObject({
  token: z.string().min(1).max(1024),
  expiresAt: isoInstant,
  connectUrl: z
    .string()
    .regex(/^wss:\/\/[a-z0-9.-]+\/v1\/connect$/)
    .max(300),
});
export type LiveArtifactConnector = z.output<
  typeof LiveArtifactConnectorSchema
>;

export const LiveArtifactCreateParamsSchema = z.strictObject({
  deviceId: LiveArtifactDeviceIdSchema,
  source: LiveArtifactSourceSchema,
  title,
  audience: SharedArtifactAudienceInputSchema,
  public: z.boolean().optional(),
  ...keyedMeta,
});
export type LiveArtifactCreateParams = z.output<
  typeof LiveArtifactCreateParamsSchema
>;

export const LiveArtifactCreateResultSchema = z.strictObject({
  artifact: LiveArtifactSchema,
  created: z.boolean(),
});
export type LiveArtifactCreateResult = z.output<
  typeof LiveArtifactCreateResultSchema
>;

export const LiveArtifactRepointParamsSchema = z.strictObject({
  artifactId: z.uuid(),
  deviceId: LiveArtifactDeviceIdSchema,
  port: LiveArtifactPortSchema,
  ...keyedMeta,
});
export type LiveArtifactRepointParams = z.output<
  typeof LiveArtifactRepointParamsSchema
>;

export const LiveArtifactResultSchema = z.strictObject({
  artifact: LiveArtifactSchema,
});
export type LiveArtifactResult = z.output<typeof LiveArtifactResultSchema>;

export const LiveArtifactConnectorTokenParamsSchema = z.strictObject({
  artifactId: z.uuid(),
  deviceId: LiveArtifactDeviceIdSchema,
});
export type LiveArtifactConnectorTokenParams = z.output<
  typeof LiveArtifactConnectorTokenParamsSchema
>;

export const LiveArtifactConnectorTokenResultSchema = z.strictObject({
  connector: LiveArtifactConnectorSchema,
});
export type LiveArtifactConnectorTokenResult = z.output<
  typeof LiveArtifactConnectorTokenResultSchema
>;

export const LiveArtifactViewerCodeParamsSchema = z.strictObject({
  artifactId: z.uuid(),
});
export type LiveArtifactViewerCodeParams = z.output<
  typeof LiveArtifactViewerCodeParamsSchema
>;

export const LiveArtifactViewerCodeResultSchema = z.strictObject({
  handoff: z.strictObject({
    origin: z
      .string()
      .regex(
        /^https:\/\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.[a-z0-9.-]+$/,
      )
      .max(8 + 37 + MAX_LIVE_ARTIFACT_SHARE_DOMAIN_LENGTH),
    code: z.string().min(1).max(1024),
    expiresAt: isoInstant,
  }),
});
export type LiveArtifactViewerCodeResult = z.output<
  typeof LiveArtifactViewerCodeResultSchema
>;

const C = SHARED_ARTIFACT_ERROR_CODES;
const L = LIVE_ARTIFACT_ERROR_CODES;

const BASE = {
  plane: 'core',
  domain: 'sharedArtifact',
  version: 1,
  placement: 'core-only',
} as const;

export const CORE_LIVE_ARTIFACT_INSTRUCTIONS = defineCanopyInstructionRegistry(
  'core',
  {
    'core.sharedArtifact.live.create': defineCanopyInstruction({
      ...BASE,
      requiredGrants: ['core.sharedArtifact.write'],
      idempotency: 'keyed',
      params: LiveArtifactCreateParamsSchema,
      result: LiveArtifactCreateResultSchema,
      error: keyedOperationErrorSchema([
        L.disabled,
        L.tooMany,
        L.portInUse,
        C.publicationDisabled,
        C.publicSharingDisabled,
        C.takenDown,
      ]),
    }),
    'core.sharedArtifact.live.repoint': defineCanopyInstruction({
      ...BASE,
      requiredGrants: ['core.sharedArtifact.write'],
      idempotency: 'keyed',
      params: LiveArtifactRepointParamsSchema,
      result: LiveArtifactResultSchema,
      error: keyedOperationErrorSchema([
        L.disabled,
        L.notLive,
        L.portInUse,
        L.otherComputer,
        C.takenDown,
      ]),
    }),
    'core.sharedArtifact.live.connectorToken': defineCanopyInstruction({
      ...BASE,
      requiredGrants: ['core.sharedArtifact.write'],
      idempotency: 'none',
      params: LiveArtifactConnectorTokenParamsSchema,
      result: LiveArtifactConnectorTokenResultSchema,
      error: inherentOperationErrorSchema([
        L.disabled,
        L.notLive,
        L.otherComputer,
        C.takenDown,
      ]),
    }),
    'core.sharedArtifact.live.viewerCode': defineCanopyInstruction({
      ...BASE,
      requiredGrants: ['core.sharedArtifact.read'],
      idempotency: 'none',
      params: LiveArtifactViewerCodeParamsSchema,
      result: LiveArtifactViewerCodeResultSchema,
      error: inherentOperationErrorSchema([
        L.disabled,
        L.notLive,
        L.notConnected,
        C.takenDown,
      ]),
    }),
  },
);
