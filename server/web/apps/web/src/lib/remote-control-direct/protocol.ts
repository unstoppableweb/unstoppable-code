/**
 * Messages between a tab and the context that owns this browser's Remote
 * Control connection: a SharedWorker, or the leader tab when SharedWorker is
 * missing (CAN-5985). Every message is validated on receipt; anything else is
 * dropped. The owner never sees another account's messages: a port is bound to
 * one account by `attach` and only that account's state reaches it.
 */
import { z } from 'zod';
import {
  PluginInstallRefreshTokenSchema,
  REMOTE_SURFACES,
  RemoteOperationFailureSchema,
  SecretRequestSettleParamsSchema,
} from '@canopy/protocol/remote-control';

export const DIRECT_PROTOCOL_VERSION = 1;

/** A tab that doesn't hold the connection never sends secret values. */
export const DIRECT_SECRET_SETTLE_OTHER_TAB_CODE = 'secret_settle_other_tab';
export const DIRECT_SECRET_SETTLE_OTHER_TAB_MESSAGE =
  "Provide secrets from the tab that's connected to your computer.";

const Id = z.string().min(1).max(64);
const DeviceId = z.string().regex(/^[A-Za-z0-9_-]{22}$/);
const Channel = z.string().min(1).max(256);
/**
 * The computer-side surface a call or subscription addresses (CAN-5985):
 * absent is the main surface; `app-advisor` is where the computer delivers
 * Orchestrator questions. Optional, so an owner from before it reads the
 * message as main.
 */
const Surface = z.enum(REMOTE_SURFACES).optional();
/** Largest attachment a tab hands the owner, as the host's upload store allows. */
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
  /**
   * A newer owner (another deployment's worker, opened by a reloaded tab)
   * took this account over; reload to use it.
   */
  'superseded',
  'protocol',
] as const;
export type DirectFailureCode = (typeof DIRECT_FAILURE_CODES)[number];

export const DirectComputerSchema = z.object({
  deviceId: DeviceId,
  name: z.string().max(120),
  online: z.boolean(),
  /** Whether this browser's key is pinned there, as last observed. */
  paired: z.enum(['paired', 'unpaired', 'unknown']),
  /** Whether the host affirmatively supports browser controllers. */
  host: z.enum(['supported', 'unsupported', 'unknown']),
  session: z.enum(['none', 'opening', 'open', 'closed']),
  /**
   * Whether the open session's host takes secret answers from here
   * (`features.secretRequestSettle`); `unknown` without an open session or
   * from an owner that predates it.
   */
  secretRequests: z.enum(['supported', 'unsupported', 'unknown']).optional(),
  /**
   * Whether the open session's host serves Bot targets (`features.bots`,
   * CAN-7400); `unknown` without an open session or from an owner that
   * predates it.
   */
  bots: z.enum(['supported', 'unsupported', 'unknown']).optional(),
  /**
   * Whether the open session's host serves Archive and Unarchive of a custom
   * Bot (`features.botsArchive`, CAN-8299); `unknown` without an open session
   * or from an owner that predates it.
   */
  botsArchive: z.enum(['supported', 'unsupported', 'unknown']).optional(),
  /** It lists the organization's suggested Bots (CAN-9877). */
  suggestedBots: z.boolean().optional(),
  /** It reads a custom Bot's triggers for Bot settings (CAN-10466). */
  botTriggers: z.boolean().optional(),
  /** It reads a custom Bot's schedules for Bot settings (CAN-10512). */
  botSchedules: z.boolean().optional(),
  /** It reads a Bot's work record for the Work panel (Bot work). */
  botWork: z.boolean().optional(),
  archiveScheduleImpact: z.boolean().optional(),
  codexPersistentEffort: z.boolean().optional(),
  /** The computer serves a chat's workflow run by its ids (CAN-9286). */
  chatWorkflowRuns: z.boolean().optional(),
  /** It also serves a run agent's transcript by those ids (CAN-9286). */
  chatWorkflowAgentTranscripts: z.boolean().optional(),
  /** It lists an agent's Slack interest terms and removes one (CAN-9847). */
  slackInterestTerms: z.boolean().optional(),
  /** The computer takes a plan approval's revision guard (CAN-9483). */
  planApprovalRevision: z.boolean().optional(),
  /** The computer reads a file by its root and path alone (CAN-8398). */
  rootRelativeFiles: z.boolean().optional(),
  /** The computer serves voice calls to this browser (CAN-8620). */
  voiceCall: z.boolean().optional(),
  /**
   * Whether the open session's host checks a delivery row editor's session
   * token (protocol 31, CAN-8815); false or absent keeps today's editor.
   */
  deliveryEditTokens: z.boolean().optional(),
  /**
   * The open session's host takes a typed send's request to steer the
   * running turn (`features.chatSendSteerIntent`, CAN-10289); the controller
   * leaves it out toward any other host, so the send queues there.
   */
  chatSendSteerIntent: z.boolean().optional(),
});
export type DirectComputer = z.infer<typeof DirectComputerSchema>;

export const DirectStateSchema = z.object({
  connection: z.enum([
    'idle',
    'connecting',
    'connected',
    'reconnecting',
    /** No visible tab for five minutes; reconnects when one is shown. */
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
  /** `unknown`: the host may have run it; never retried automatically. */
  outcome: z.enum(['unknown', 'not_run']).optional(),
  /** The host's curated advice (status and retry only), as the peer sent it. */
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
  /** Store a composer attachment on the computer; resolves its path there. */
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
  /**
   * Answer a waiting secret form on the computer (`secret-request.settle`,
   * U7). The owner forwards it at once over the encrypted session and keeps
   * nothing; it is never queued while the computer is offline.
   */
  z.object({
    v,
    type: z.literal('secret-request-settle'),
    id: Id,
    deviceId: DeviceId,
    params: SecretRequestSettleParamsSchema,
  }),
  /**
   * Whether the computer's open session listed a core operation at a
   * version, waiting for a session being opened (CAN-8398 4b-1).
   */
  z.object({
    v,
    type: z.literal('core-lists'),
    id: Id,
    deviceId: DeviceId,
    operation: Channel,
    version: z.number().int().positive(),
  }),
  /** A `core.call` on the computer's session, within `deadlineMs` (4b-1). */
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
  z.object({ v, type: z.literal('unsubscribe'), id: Id }),
  /** Stop waiting; the host-side effect, if any, is not undone. */
  z.object({ v, type: z.literal('cancel'), id: Id }),
  z.object({ v, type: z.literal('connect'), id: Id, deviceId: DeviceId }),
  z.object({ v, type: z.literal('pair'), id: Id, target: PairTargetSchema }),
  z.object({ v, type: z.literal('reset-identity'), id: Id }),
  /**
   * Asks the owner whether it can keep a non-extractable key where it runs
   * (WebKit's SharedWorker cannot); needs no `attach`.
   */
  z.object({ v, type: z.literal('probe'), id: Id }),
]);
export type TabMessage = z.infer<typeof TabMessageSchema>;

export const OwnerMessageSchema = z.discriminatedUnion('type', [
  z.object({
    v,
    type: z.literal('attached'),
    accountKey: z.string(),
    /**
     * This owner understands `core-lists` and `core-call` (CAN-8398 4b-1).
     * An owner from an older build omits it and drops those messages.
     */
    coreCalls: z.literal(true).optional(),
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

/** A MessagePort, or a leader-tab channel that behaves like one. */
export interface DirectPort {
  postMessage(message: TabMessage | OwnerMessage): void;
  /**
   * Whether a message sent now reaches the owner without leaving this
   * context (a worker's MessagePort, or the tab that owns the connection).
   * A follower tab's messages cross a BroadcastChannel every same-origin
   * tab can read, so secret values are never sent from one.
   */
  sendsPrivately(): boolean;
  /** Returns a function that removes the listener. */
  onMessage(listener: (data: unknown) => void): () => void;
  close(): void;
}
