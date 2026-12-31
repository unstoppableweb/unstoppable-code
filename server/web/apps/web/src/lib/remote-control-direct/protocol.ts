import { z } from 'zod';
import {
  CoreCallErrorSchema,
  PluginInstallRefreshTokenSchema,
  REMOTE_SURFACES,
  RemoteFilesOnlyFeatureSchema,
  RemoteOperationFailureSchema,
  SecretRequestSettleParamsSchema,
} from '@canopy/protocol/remote-control';

export const DIRECT_PROTOCOL_VERSION = 1;

export const DIRECT_SECRET_SETTLE_OTHER_TAB_CODE = 'secret_settle_other_tab';
export const DIRECT_SECRET_SETTLE_OTHER_TAB_MESSAGE =
  "Provide secrets from the tab that's connected to your computer.";

const Id = z.string().min(1).max(64);
const DeviceId = z.string().regex(/^[A-Za-z0-9_-]{22}$/);
const Channel = z.string().min(1).max(256);
const Surface = z.enum(REMOTE_SURFACES).optional();
export const DIRECT_UPLOAD_MAX_BYTES = 240 * 1024 * 1024;

export const DIRECT_FAILURE_CODES = [
  'browser_unsupported',
  'identity_unavailable',
  'relay_unsupported',
  'host_unsupported',
  'unauthorized',
  'feature_disabled',
  'entitlement_denied',
  'entitlement_unavailable',
  'origin_mismatch',
  'too_many_devices',
  'not_paired',
  'offline',
  'pairing_denied',
  'pairing_expired',
  'pairing_failed',
  'superseded',
  'protocol',
] as const;
export type DirectFailureCode = (typeof DIRECT_FAILURE_CODES)[number];

export const DirectComputerSchema = z.object({
  deviceId: DeviceId,
  name: z.string().max(120),
  online: z.boolean(),
  paired: z.enum(['paired', 'unpaired', 'unknown']),
  host: z.enum(['supported', 'unsupported', 'unknown']),
  session: z.enum(['none', 'opening', 'open', 'closed']),
  secretRequests: z.enum(['supported', 'unsupported', 'unknown']).optional(),
  bots: z.enum(['supported', 'unsupported', 'unknown']).optional(),
  botsArchive: z.enum(['supported', 'unsupported', 'unknown']).optional(),
  suggestedBots: z.boolean().optional(),
  botTriggers: z.boolean().optional(),
  botSchedules: z.boolean().optional(),
  botWork: z.boolean().optional(),
  botMode: z.boolean().optional(),
  botSignIns: z.boolean().optional(),
  archiveScheduleImpact: z.boolean().optional(),
  codexPersistentEffort: z.boolean().optional(),
  chatWorkflowRuns: z.boolean().optional(),
  chatWorkflowAgentTranscripts: z.boolean().optional(),
  slackInterestTerms: z.boolean().optional(),
  planApprovalRevision: z.boolean().optional(),
  rootRelativeFiles: z.boolean().optional(),
  voiceCall: z.boolean().optional(),
  deliveryEditTokens: z.boolean().optional(),
  chatSendSteerIntent: z.boolean().optional(),
  filesOnly: RemoteFilesOnlyFeatureSchema.optional(),
});
export type DirectComputer = z.infer<typeof DirectComputerSchema>;

export const DirectStateSchema = z.object({
  connection: z.enum([
    'idle',
    'connecting',
    'connected',
    'reconnecting',
    'suspended',
    'failed',
  ]),
  failure: z.enum(DIRECT_FAILURE_CODES).nullable(),
  computers: z.array(DirectComputerSchema).max(64),
});
export type DirectState = z.infer<typeof DirectStateSchema>;

export const DirectErrorSchema = z.object({
  name: z.string().max(120),
  message: z.string().max(2000),
  code: z.string().max(120).optional(),
  outcome: z.enum(['unknown', 'not_run']).optional(),
  operationFailure: RemoteOperationFailureSchema.optional(),
});
export type DirectError = z.infer<typeof DirectErrorSchema>;

export const PairTargetSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('link'),
    deviceId: DeviceId,
    secret: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  }),
  z.object({ kind: z.literal('code'), deviceId: DeviceId }),
]);
export type PairTarget = z.infer<typeof PairTargetSchema>;

export const DirectCoreStreamEventSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('open') }),
  z.object({ kind: z.literal('frame'), frame: z.unknown() }),
  z.object({
    kind: z.literal('paused'),
    reason: z.enum([
      'disconnected',
      'stream_ended',
      'refused',
      'owner_unsupported',
    ]),
    error: CoreCallErrorSchema.optional(),
  }),
  z.object({ kind: z.literal('ended') }),
]);
export type DirectCoreStreamEvent = z.infer<typeof DirectCoreStreamEventSchema>;

const v = z.literal(DIRECT_PROTOCOL_VERSION);

export const TabMessageSchema = z.discriminatedUnion('type', [
  z.object({
    v,
    type: z.literal('attach'),
    accountKey: z.string().min(1).max(128),
    authGeneration: z.string().min(1).max(256),
  }),
  z.object({ v, type: z.literal('detach') }),
  z.object({ v, type: z.literal('visibility'), visible: z.boolean() }),
  z.object({ v, type: z.literal('ping') }),
  z.object({
    v,
    type: z.literal('invoke'),
    id: Id,
    deviceId: DeviceId,
    channel: Channel,
    args: z.array(z.unknown()).max(64),
    surface: Surface,
    installRefreshToken:
      PluginInstallRefreshTokenSchema.optional().catch(undefined),
  }),
  z.object({
    v,
    type: z.literal('send'),
    deviceId: DeviceId,
    channel: Channel,
    args: z.array(z.unknown()).max(64),
    surface: Surface,
  }),
  z.object({
    v,
    type: z.literal('subscribe'),
    id: Id,
    deviceId: DeviceId,
    channel: Channel,
    surface: Surface,
  }),
  z.object({
    v,
    type: z.literal('upload'),
    id: Id,
    deviceId: DeviceId,
    fileName: z.string().min(1).max(1024),
    bytes: z
      .instanceof(Uint8Array)
      .refine((bytes) => bytes.byteLength <= DIRECT_UPLOAD_MAX_BYTES),
  }),
  z.object({
    v,
    type: z.literal('secret-request-settle'),
    id: Id,
    deviceId: DeviceId,
    params: SecretRequestSettleParamsSchema,
  }),
  z.object({
    v,
    type: z.literal('core-lists'),
    id: Id,
    deviceId: DeviceId,
    operation: Channel,
    version: z.number().int().positive(),
  }),
  z.object({
    v,
    type: z.literal('core-call'),
    id: Id,
    deviceId: DeviceId,
    operation: Channel,
    version: z.number().int().positive(),
    params: z.unknown(),
    deadlineMs: z.number().int().positive().max(120_000),
  }),
  z.object({
    v,
    type: z.literal('core-subscribe'),
    id: Id,
    deviceId: DeviceId,
    operation: Channel,
    version: z.number().int().positive(),
    params: z.unknown(),
  }),
  z.object({ v, type: z.literal('core-unsubscribe'), id: Id }),
  z.object({ v, type: z.literal('unsubscribe'), id: Id }),
  z.object({ v, type: z.literal('cancel'), id: Id }),
  z.object({
    v,
    type: z.literal('connect'),
    id: Id,
    deviceId: DeviceId,
    refresh: z.literal(true).optional(),
  }),
  z.object({ v, type: z.literal('pair'), id: Id, target: PairTargetSchema }),
  z.object({ v, type: z.literal('reset-identity'), id: Id }),
  z.object({ v, type: z.literal('probe'), id: Id }),
]);
export type TabMessage = z.infer<typeof TabMessageSchema>;

export const OwnerMessageSchema = z.discriminatedUnion('type', [
  z.object({
    v,
    type: z.literal('attached'),
    accountKey: z.string(),
    coreCalls: z.literal(true).optional(),
    coreStreams: z.literal(true).optional(),
  }),
  z.object({ v, type: z.literal('state'), state: DirectStateSchema }),
  z.object({ v, type: z.literal('result'), id: Id, value: z.unknown() }),
  z.object({ v, type: z.literal('error'), id: Id, error: DirectErrorSchema }),
  z.object({
    v,
    type: z.literal('push'),
    id: Id,
    args: z.array(z.unknown()).max(64),
  }),
  z.object({
    v,
    type: z.literal('core-event'),
    id: Id,
    event: DirectCoreStreamEventSchema,
  }),
  z.object({
    v,
    type: z.literal('pair-code'),
    id: Id,
    code: z.string().regex(/^\d{6}$/),
  }),
  z.object({ v, type: z.literal('pong') }),
  z.object({
    v,
    type: z.literal('probe-result'),
    id: Id,
    keyStorage: z.boolean(),
  }),
]);
export type OwnerMessage = z.infer<typeof OwnerMessageSchema>;

export interface DirectPort {
  postMessage(message: TabMessage | OwnerMessage): void;
  sendsPrivately(): boolean;
  onMessage(listener: (data: unknown) => void): () => void;
  close(): void;
}
