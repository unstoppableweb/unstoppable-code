import { z } from 'zod';
import { CanonicalMacSchema } from './security';
import { DEVICE_PLATFORMS, DEVICE_KINDS } from '../device-relay/index';
import { CanopyRetryDirectiveSchema } from '../canopy-core/errors';
import {
  BotAgentGlyphSchema,
  BotNameSchema,
} from '../canopy-core/core/bots/record';
import {
  AGENT_SECRET_NAME_PATTERN,
  AGENT_SECRET_VALUE_MAX_LENGTH,
} from '../agent-secrets/names';
import {
  REMOTE_SURFACES,
  ACCOUNT_PROXY_SIGN_IN_STATE_PATTERN,
} from './constants';

export const REMOTE_METHODS = {
  hello: 'session.hello',
  invoke: 'ipc.invoke',
  uploadPut: 'upload.put',
  fileRead: 'file.read',
  previewHtmlFile: 'preview.html-file',
  dialogOpen: 'dialog.open',
  appAdvisorWindow: 'appAdvisor.window',
  accountProxySignInOpen: 'account-proxy.sign-in.open',
  accountProxySignInCallback: 'account-proxy.sign-in.callback',
  mcpSignInOpen: 'mcp.oauth.sign-in.open',
  mcpSignInCallback: 'mcp.oauth.sign-in.callback',
  pairRequest: 'pair.request',
  pairRevoke: 'pair.revoke',
  secretRequestSettle: 'secret-request.settle',
  coreCall: 'core.call',
  coreSubscribe: 'core.subscribe',
  coreUnsubscribe: 'core.unsubscribe',
  sessionClock: 'session.clock',
  tunnelOpen: 'tunnel.open',
} as const;

export const REMOTE_EVENTS = {
  accountProxySignInEnded: 'account-proxy.sign-in.ended',
  mcpSignInEnded: 'mcp.oauth.sign-in.ended',
  ipcSend: 'ipc.send',
  push: 'ipc.push',
  ended: 'session.ended',
  appAdvisorWindowState: 'appAdvisor.windowState',
  coreEvent: 'core.event',
  tunnelData: 'tunnel.data',
  tunnelCredit: 'tunnel.credit',
  tunnelEnd: 'tunnel.end',
  tunnelReset: 'tunnel.reset',
} as const;

export const REMOTE_PROTOCOL_VERSION = 40;

export const DELIVERY_EDIT_TOKEN_PROTOCOL_VERSION = 31;

export const DESKTOP_SEND_REFUSAL_MIN_PROTOCOL_VERSION = 21;

export const WEB_CONTROLLER_MIN_PROTOCOL_VERSION = 29;

type FloorReasons = Readonly<
  Record<number, { readonly ticket: string; readonly why: string }>
>;

export const WEB_CONTROLLER_FLOOR_REASONS: FloorReasons = {
  29: {
    ticket: 'CAN-8003',
    why: 'Worktree rows carry uuid and displayName instead of id, and worktree IDs are UUIDs. An older host answers with name-keyed rows that the web misreads.',
  },
  19: {
    ticket: 'CAN-6187',
    why: 'pipelines:execute takes targetId. An older host ignores it and runs a cloud run on that computer.',
  },
  17: {
    ticket: 'controller profiles',
    why: 'First protocol with controller profiles. Host features (controllerProfiles, pairingProof, hostedDelegation) are checked separately.',
  },
};

export const DESKTOP_ONE_WINDOW_MODE = 'one-window';

export const DESKTOP_ONE_WINDOW_MIN_PROTOCOL_VERSION = 29;

export const DESKTOP_ONE_WINDOW_FLOOR_REASONS: FloorReasons = {
  29: {
    ticket: 'CAN-8003',
    why: "Worktree IDs become UUIDs. A computer on 28 or below sends worktree names and keeps them across a reconnect; a freed name can name another worktree's checkout folder here.",
  },
  26: {
    ticket: 'CAN-7758',
    why: 'One-window mode itself. A host on 25 or below has no one-window profile and refuses a desktop controller on another protocol.',
  },
};

export const RemoteVersionSchema = z.object({
  protocolVersion: z.number().int().positive(),
  appVersion: z.string().min(1).max(64),
});
export type RemoteVersion = z.infer<typeof RemoteVersionSchema>;

export const REMOTE_TRANSPORT_RESUME_VERSION = 1;
export const RemoteTransportFeaturesSchema = z.object({
  resume: z.number().int().positive().optional(),
});
export type RemoteTransportFeatures = z.infer<
  typeof RemoteTransportFeaturesSchema
>;

export function codexPersistentPromptText(text: string): string | undefined {
  return /^\s*\/persistent(?:\s+|$)([\s\S]*)$/.exec(text)?.[1]?.trim();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function record(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}

function isCodexRoute(route: Record<string, unknown>): boolean {
  return (
    route.providerType === 'codex' &&
    (route.executionHarness === undefined || route.executionHarness === 'codex')
  );
}

export const FAILED_TURN_RETRY_PREFIX = 'failed-turn-retry';

export function isCodexPersistentComposerPrompt(command: unknown): boolean {
  return (
    isRecord(command) &&
    typeof command.text === 'string' &&
    codexPersistentPromptText(command.text) !== undefined &&
    (command.initiationSource === undefined ||
      command.initiationSource === 'user' ||
      command.initiationSource === 'portal') &&
    !command.agentSent &&
    !command.agentSenderProvenance &&
    !command.agentSendSetup &&
    !command.watcherFired &&
    !command.watcherDeliveryId &&
    !command.quickTurn &&
    command.inputMode !== 'voice' &&
    !(
      typeof command.userMessageId === 'string' &&
      command.userMessageId.startsWith(`${FAILED_TURN_RETRY_PREFIX}-`)
    ) &&
    !command.automationDispatch &&
    !command.systemInitiation &&
    !command.planReviewApproval &&
    !command.trackedPlanImplementation &&
    !command.managedDelegationDeliveryId &&
    !command.hiddenContext &&
    !command.turnOverride &&
    !command.asyncQuestionId
  );
}

export function inheritedPersistentPromptTarget(
  payload: unknown,
): { projectId: string; worktreeId: string; chatId: string } | undefined {
  if (!isRecord(payload)) return undefined;
  const { projectId, worktreeId, command } = payload;
  if (
    !isRecord(command) ||
    command.type !== 'chat.send_message' ||
    command.providerType !== undefined ||
    (command.executionHarness !== undefined &&
      command.executionHarness !== 'codex') ||
    typeof projectId !== 'string' ||
    typeof worktreeId !== 'string' ||
    typeof command.chatId !== 'string' ||
    !isCodexPersistentComposerPrompt(command)
  )
    return undefined;
  return { projectId, worktreeId, chatId: command.chatId };
}

export function chatStateUsesCodex(state: unknown, chatId: string): boolean {
  const tabs = record(record(state)?.tabsFile)?.tabs;
  return (
    Array.isArray(tabs) &&
    tabs.some(
      (tab: unknown) => isRecord(tab) && tab.id === chatId && isCodexRoute(tab),
    )
  );
}

const SEND_STEER_INTENT_FIELDS: ReadonlySet<string> = new Set([
  'sendWhileRunning',
  'steerTurnId',
]);

function withoutSteerIntentFields(
  value: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const keys = Object.keys(value);
  if (!keys.some((key) => SEND_STEER_INTENT_FIELDS.has(key))) return undefined;
  return Object.fromEntries(
    keys
      .filter((key) => !SEND_STEER_INTENT_FIELDS.has(key))
      .map((key) => [key, value[key]]),
  );
}

export function withoutSendSteerIntent(
  channel: string,
  args: readonly unknown[],
): readonly unknown[] {
  const request = record(args[0]);
  if (!request) return args;
  if (channel === 'chat:send-message') {
    const stripped = withoutSteerIntentFields(request);
    return stripped === undefined ? args : [stripped, ...args.slice(1)];
  }
  const command = record(request.command);
  if (channel !== 'chat:command' || command?.type !== 'chat.send_message')
    return args;
  const stripped = withoutSteerIntentFields(command);
  return stripped === undefined
    ? args
    : [{ ...request, command: stripped }, ...args.slice(1)];
}

export function withoutPluginBase(
  channel: string,
  args: readonly unknown[],
): readonly unknown[] {
  const request = record(args[0]);
  const command = record(request?.command);
  if (
    channel !== 'chat:command' ||
    command?.type !== 'chat.patch_tab_settings' ||
    !('basedOnChatPlugins' in command)
  )
    return args;
  const { basedOnChatPlugins: _shown, ...plain } = command;
  void _shown;
  return [{ ...request, command: plain }, ...args.slice(1)];
}

export function requestsCodexPersistentEffort(
  channel: string,
  payload: unknown,
  { classifyPrompt = true }: { classifyPrompt?: boolean } = {},
): boolean {
  const request = record(payload);
  if (!request) return false;
  const hasExplicitEffort = (value: unknown): boolean => {
    const settings = record(value);
    return (
      settings?.thinkingLevel === 'persistent' ||
      record(settings?.modelConfig)?.thinkingLevel === 'persistent'
    );
  };
  if (channel === 'thinking:level-toggle')
    return request.level === 'persistent';
  if (channel === 'chat:queue-edit' || channel === 'chat:queue-force')
    return (
      hasExplicitEffort(request) || hasExplicitEffort(request.turnOverride)
    );
  if (channel !== 'chat:command' && channel !== 'chat:send-message')
    return false;
  const command =
    channel === 'chat:command' ? record(request.command) : request;
  if (!command) return false;
  if (channel === 'chat:command') {
    switch (command.type) {
      case 'chat.create_tab':
        return hasExplicitEffort(command) || hasExplicitEffort(command.seedTab);
      case 'chat.patch_tab_settings':
        return hasExplicitEffort(command.patch);
      case 'chat.set_model':
        return hasExplicitEffort(command.settings);
      case 'chat.edit_queued_message':
      case 'chat.force_queued_message':
      case 'chat.steer_queued_message':
        return (
          hasExplicitEffort(command) || hasExplicitEffort(command.turnOverride)
        );
      case 'chat.send_message':
        break;
      default:
        return false;
    }
  }
  return (
    hasExplicitEffort(command) ||
    hasExplicitEffort(command.turnOverride) ||
    (classifyPrompt &&
      isCodexRoute(command) &&
      isCodexPersistentComposerPrompt(command))
  );
}

export const HelloParamsSchema = z.object({
  version: RemoteVersionSchema,
  controller: z
    .object({
      kind: z.enum(DEVICE_KINDS),
      minVersion: z.number().int().min(1),
      mode: z.string().min(1).max(64).optional(),
    })
    .optional(),
  transport: RemoteTransportFeaturesSchema.optional(),
  exactWorktreeBaseBranch: z.boolean().optional(),
  queuedHookStatus: z.boolean().optional(),
  secretRequestSettleReason: z.boolean().optional(),
  codexPersistentEffort: z.boolean().optional(),
  issueSnapshotKinds: z
    .boolean()
    .optional()
    .describe(
      'The controller reads issue:<provider> prompt kinds and worktree.create_from source issue.',
    ),
  webPreview: z.object({ version: z.number().int().positive() }).optional(),
  expiries: z.boolean().optional(),
  coreCalls: z.boolean().optional(),
  chatStateOutputAppends: z.boolean().optional(),
});
export type HelloParams = z.infer<typeof HelloParamsSchema>;

export const SessionClockReadingSchema = z.object({
  reading: z.number().finite().nonnegative(),
  generation: z.number().int().positive(),
});
export type SessionClockReading = z.infer<typeof SessionClockReadingSchema>;

export const REMOTE_TUNNEL_VERSION = 1;
export const TUNNEL_MAX_CHUNK_BYTES = 32 * 1024;
export const TUNNEL_INITIAL_WINDOW_BYTES = 256 * 1024;
export const TUNNEL_SESSION_WINDOW_BYTES = 4 * 1024 * 1024;
export const TUNNEL_MAX_STREAMS = 256;
export const TUNNEL_MAX_STREAM_ID = 0xffff_ffff;
const TUNNEL_MAX_HOST_LENGTH = 253;

export const TunnelStreamIdSchema = z
  .number()
  .int()
  .min(1)
  .max(TUNNEL_MAX_STREAM_ID);

export const TUNNEL_DESTINATION_CLASSES = ['loopback', 'lan'] as const;
export type TunnelDestinationClass =
  (typeof TUNNEL_DESTINATION_CLASSES)[number];

export const TunnelOpenParamsSchema = z.object({
  streamId: TunnelStreamIdSchema,
  host: z.string().min(1).max(TUNNEL_MAX_HOST_LENGTH),
  port: z.number().int().min(1).max(65535),
  class: z.enum(TUNNEL_DESTINATION_CLASSES),
  tls: z.boolean().optional(),
});
export type TunnelOpenParams = z.infer<typeof TunnelOpenParamsSchema>;

export const TUNNEL_OPEN_FAILURE_CODES = [
  'refused',
  'unreachable',
  'policy',
  'limit',
  'unavailable',
] as const;
export type TunnelOpenFailureCode = (typeof TUNNEL_OPEN_FAILURE_CODES)[number];

export const TunnelOpenResultSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true) }),
  z.object({ ok: z.literal(false), code: z.enum(TUNNEL_OPEN_FAILURE_CODES) }),
]);
export type TunnelOpenResult = z.infer<typeof TunnelOpenResultSchema>;

export const TunnelDataParamsSchema = z.object({
  streamId: TunnelStreamIdSchema,
  bytes: z
    .instanceof(Uint8Array)
    .refine(
      (bytes) =>
        bytes.byteLength > 0 && bytes.byteLength <= TUNNEL_MAX_CHUNK_BYTES,
    ),
});
export type TunnelDataParams = z.infer<typeof TunnelDataParamsSchema>;

export const TunnelCreditParamsSchema = z.object({
  streamId: TunnelStreamIdSchema,
  bytes: z.number().int().min(1).max(TUNNEL_SESSION_WINDOW_BYTES),
});
export type TunnelCreditParams = z.infer<typeof TunnelCreditParamsSchema>;

export const TunnelEndParamsSchema = z.object({
  streamId: TunnelStreamIdSchema,
});
export type TunnelEndParams = z.infer<typeof TunnelEndParamsSchema>;

export const TUNNEL_RESET_CODES = [
  'cancelled',
  'error',
  'protocol',
  'flow_control',
] as const;
export type TunnelResetCode = (typeof TUNNEL_RESET_CODES)[number];

export const TunnelResetParamsSchema = z.object({
  streamId: TunnelStreamIdSchema,
  code: z.enum(TUNNEL_RESET_CODES),
});
export type TunnelResetParams = z.infer<typeof TunnelResetParamsSchema>;

export const WebPreviewHostFeatureSchema = z.object({
  version: z.number().int().positive(),
  maxStreams: z.number().int().min(1).max(TUNNEL_MAX_STREAMS),
  initialWindowBytes: z
    .number()
    .int()
    .min(TUNNEL_MAX_CHUNK_BYTES)
    .max(TUNNEL_SESSION_WINDOW_BYTES),
  lan: z.boolean(),
});
export type WebPreviewHostFeature = z.infer<typeof WebPreviewHostFeatureSchema>;

export const SessionEndedParamsSchema = z.object({
  reason: z.enum(['disconnected', 'revoked']),
});

export type RemoteSessionEndReason = z.infer<
  typeof SessionEndedParamsSchema
>['reason'];

export const RemoteSurfaceSchema = z.enum(REMOTE_SURFACES);

export const CoreCallExpirySchema = z.object({
  at: z.number().finite().nonnegative(),
  generation: z.number().int().positive(),
});

export const InvokeParamsSchema = z.object({
  channel: z.string().min(1).max(256),
  args: z.array(z.unknown()),
  surface: RemoteSurfaceSchema.optional(),
});

export const PluginInstallRefreshTokenSchema = z.uuidv4();

export const PluginInstallRefreshNoticeSchema = z.object({
  installRefreshToken: PluginInstallRefreshTokenSchema,
});
export type PluginInstallRefreshNotice = z.infer<
  typeof PluginInstallRefreshNoticeSchema
>;

export const InvokeRequestParamsSchema = InvokeParamsSchema.extend({
  installRefreshToken:
    PluginInstallRefreshTokenSchema.optional().catch(undefined),
  expiry: CoreCallExpirySchema.optional().catch(undefined),
});

export const AppAdvisorWindowParamsSchema = z.object({
  action: z.enum(['open', 'ensure', 'close', 'focus_main']),
  focus: z.boolean().optional(),
  background: z.boolean().optional(),
});
export type AppAdvisorWindowParams = z.infer<
  typeof AppAdvisorWindowParamsSchema
>;

export const AppAdvisorWindowStateParamsSchema = z.object({
  open: z.boolean(),
  focused: z.boolean(),
});
export type AppAdvisorWindowStateParams = z.infer<
  typeof AppAdvisorWindowStateParamsSchema
>;

export const UploadPutParamsSchema = z.object({
  fileName: z.string().max(1024),
  bytes: z.instanceof(Uint8Array),
});

export const UploadPutResultSchema = z.object({ path: z.string() });

export const REMOTE_FILE_READ_CHUNK_BYTES = 4 * 1024 * 1024;

export const REMOTE_FILE_OPEN_MAX_BYTES = 240 * 1024 * 1024;

export const REMOTE_FILE_OPEN_TOO_LARGE_MESSAGE =
  'File is too large to open from the other computer.';

export const RemoteFileTargetSchema = z.object({
  absolutePath: z.string().min(1).max(4096),
  projectId: z.string().min(1).max(256).optional(),
  worktreeId: z.string().min(1).max(256).optional(),
});
export type RemoteFileTarget = z.infer<typeof RemoteFileTargetSchema>;

export const FileReadParamsSchema = RemoteFileTargetSchema.extend({
  offset: z.number().int().nonnegative().max(REMOTE_FILE_OPEN_MAX_BYTES),
  length: z.number().int().positive().max(REMOTE_FILE_READ_CHUNK_BYTES),
});
export type FileReadParams = z.infer<typeof FileReadParamsSchema>;

export const FileReadResultSchema = z.object({
  fileName: z.string().min(1).max(1024),
  sizeBytes: z.number().int().nonnegative(),
  modifiedAtMs: z.number(),
  bytes: z.instanceof(Uint8Array),
});
export type FileReadResult = z.infer<typeof FileReadResultSchema>;

export const PreviewHtmlFileParamsSchema = z.strictObject({
  absolutePath: z.string().min(1).max(4096),
  projectId: z.string().min(1).max(256),
  worktreeId: z.string().min(1).max(256),
});
export type PreviewHtmlFileParams = z.infer<typeof PreviewHtmlFileParamsSchema>;

export const PreviewHtmlFileResultSchema = z.strictObject({
  host: z.string().regex(/^h-[0-9a-f]{32}\.localhost$/),
  port: z.number().int().min(1).max(65535),
  path: z
    .string()
    .regex(/^\/[\w-]{43}\/[^/]/)
    .max(2048),
});
export type PreviewHtmlFileResult = z.infer<typeof PreviewHtmlFileResultSchema>;

export const REMOTE_CORE_OPERATIONS = {
  'core.update.status.get': 1,
  'core.update.events': 1,
  'core.update.check': 1,
  'core.update.download': 1,
  'core.update.apply': 1,
  'core.update.apply.cancel': 1,
} as const;
export type RemoteCoreOperation = keyof typeof REMOTE_CORE_OPERATIONS;

export const REMOTE_BROWSER_CORE_OPERATIONS = {
  'worker.filesystem.roots.list': 1,
  'worker.filesystem.directory.list': 1,
  'worker.filesystem.search': 1,
  'worker.filesystem.link.resolve': 1,
} as const;

export const REMOTE_CORE_DEFAULT_DEADLINE_MS = 30_000;

export const REMOTE_FILES_ONLY_MAX_PROJECTS = 64;
export const REMOTE_FILES_ONLY_MAX_WORKTREES = 500;
export const REMOTE_FILES_ONLY_MAX_TEXT = 512;

const FilesOnlyText = z.string().min(1).max(REMOTE_FILES_ONLY_MAX_TEXT);

export const RemoteFilesOnlyFeatureSchema = z.object({
  projects: z
    .array(
      z.object({
        id: FilesOnlyText,
        name: FilesOnlyText,
        kind: z.enum(['code', 'cowork']).optional(),
        worktrees: z
          .array(z.object({ id: FilesOnlyText, name: FilesOnlyText }))
          .max(REMOTE_FILES_ONLY_MAX_WORKTREES),
      }),
    )
    .max(REMOTE_FILES_ONLY_MAX_PROJECTS),
});
export type RemoteFilesOnlyFeature = z.infer<
  typeof RemoteFilesOnlyFeatureSchema
>;

export function isFilesOnlyHomeProject(
  project: RemoteFilesOnlyFeature['projects'][number],
): boolean {
  return (
    project.kind === 'cowork' ||
    (project.kind === undefined && project.worktrees.length === 0)
  );
}

export const HelloResultSchema = z.object({
  name: z.string(),
  platform: z.enum(DEVICE_PLATFORMS),
  appVersion: z.string(),
  version: RemoteVersionSchema.optional(),
  coreOperations: z
    .record(z.string().min(1).max(256), z.number().int().positive())
    .optional(),
  features: z
    .object({
      controllerProfiles: z.boolean(),
      pairingProof: z.boolean(),
      hostedDelegation: z.boolean(),
      pairRevoke: z.boolean().optional(),
      archiveScheduleImpact: z.boolean().optional(),
      chatWorkflowRuns: z.boolean().optional(),
      chatWorkflowAgentTranscripts: z.boolean().optional(),
      slackInterestTerms: z.boolean().optional(),
      slackAgentThreads: z.boolean().optional(),
      planApprovalRevision: z.boolean().optional(),
      rootRelativeFiles: z.boolean().optional(),
      rootRelativeReferences: z.boolean().optional(),
      secretRequestSettle: z.boolean().optional(),
      exactWorktreeBaseBranch: z.boolean().optional(),
      codexPersistentEffort: z.boolean().optional(),
      chatSendSteerIntent: z.boolean().optional(),
      chatPluginBase: z.boolean().optional(),
      bots: z.boolean().optional(),
      botsArchive: z.boolean().optional(),
      suggestedBots: z.boolean().optional(),
      botTriggers: z.boolean().optional(),
      botSchedules: z.boolean().optional(),
      botWork: z.boolean().optional(),
      botMode: z.boolean().optional(),
      botSignIns: z.boolean().optional(),
      botDecisions: z.boolean().optional(),
      planImportInstruction: z.boolean().optional(),
      webPreview: WebPreviewHostFeatureSchema.optional(),
      voiceCall: z.boolean().optional(),
      oneWindow: z
        .object({
          capabilities: z.array(z.string().min(1).max(64)).max(256),
        })
        .optional(),
      mcpSignIn: z.boolean().optional(),
      chatStateOutputAppends: z.boolean().optional(),
      filesOnly: RemoteFilesOnlyFeatureSchema.optional(),
    })
    .optional(),
  transport: RemoteTransportFeaturesSchema.optional(),
  clock: SessionClockReadingSchema.optional(),
  orchestratorName: BotNameSchema.optional(),
  orchestratorGlyph: BotAgentGlyphSchema.optional(),
});
export type HelloResult = z.infer<typeof HelloResultSchema>;

const CoreOperationRefSchema = z.object({
  operation: z.string().min(1).max(256),
  version: z.number().int().positive(),
});

export const CoreCallParamsSchema = CoreOperationRefSchema.extend({
  params: z.unknown(),
  expiry: CoreCallExpirySchema.optional(),
});
export type CoreCallParams = z.infer<typeof CoreCallParamsSchema>;

export const CoreCallErrorSchema = z.object({
  kind: z.string().min(1).max(64),
  message: z.string().max(8192),
  code: z.string().max(512).optional(),
  details: z.unknown().optional(),
  retry: CanopyRetryDirectiveSchema.optional(),
});
export type CoreCallError = z.infer<typeof CoreCallErrorSchema>;

export const CoreCallResultSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), result: z.unknown() }),
  z.object({ ok: z.literal(false), error: CoreCallErrorSchema }),
]);
export type CoreCallResult = z.infer<typeof CoreCallResultSchema>;

export const CoreSubscribeParamsSchema = CoreCallParamsSchema.extend({
  subscriptionKey: z.string().min(1).max(128),
});
export type CoreSubscribeParams = z.infer<typeof CoreSubscribeParamsSchema>;

export const CoreUnsubscribeParamsSchema = z.object({
  subscriptionKey: z.string().min(1).max(128),
});

export const CoreEventParamsSchema = z.object({
  subscriptionKey: z.string().min(1).max(128),
  frame: z.unknown(),
});
export type CoreEventParams = z.infer<typeof CoreEventParamsSchema>;

export const DialogOpenParamsSchema = z.object({
  title: z.string().max(200).optional(),
  properties: z.array(z.string()).max(16),
});
export type DialogOpenParams = z.infer<typeof DialogOpenParamsSchema>;

export const DialogOpenResultSchema = z.object({
  canceled: z.boolean(),
  filePaths: z.array(z.string()),
});
export type DialogOpenResult = z.infer<typeof DialogOpenResultSchema>;

const AccountProxySignInStateSchema = z
  .string()
  .regex(ACCOUNT_PROXY_SIGN_IN_STATE_PATTERN);

export const AccountProxySignInOpenParamsSchema = z.object({
  provider: z.enum(['claude', 'codex']),
  url: z.string().min(1).max(4096),
  state: AccountProxySignInStateSchema,
});
export type AccountProxySignInOpenParams = z.infer<
  typeof AccountProxySignInOpenParamsSchema
>;

export const AccountProxySignInCallbackParamsSchema = z
  .object({
    state: AccountProxySignInStateSchema,
    code: z.string().min(1).max(4096).nullable(),
    error: z.string().min(1).max(1024).nullable(),
  })
  .refine((value) => value.code !== null || value.error !== null);
export type AccountProxySignInCallbackParams = z.infer<
  typeof AccountProxySignInCallbackParamsSchema
>;

export const AccountProxySignInEndedParamsSchema = z.object({
  state: AccountProxySignInStateSchema,
});

export const McpSignInStateSchema = z.string().regex(/^[A-Za-z0-9_-]{22}$/);

export const McpSignInOpenParamsSchema = z.object({
  serverId: z.string().min(1).max(256),
  authorizeUrl: z.string().min(1).max(8192),
  redirectUri: z.string().min(1).max(512),
  state: McpSignInStateSchema,
  startId: McpSignInStateSchema,
});
export type McpSignInOpenParams = z.infer<typeof McpSignInOpenParamsSchema>;

export const McpSignInCallbackParamsSchema = z
  .object({
    state: McpSignInStateSchema,
    code: z.string().min(1).max(4096).nullable(),
    error: z.string().min(1).max(256).nullable(),
    errorDescription: z.string().min(1).max(1024).nullable(),
    iss: z.string().min(1).max(2048).nullable(),
  })
  .refine((value) => value.code !== null || value.error !== null);
export type McpSignInCallbackParams = z.infer<
  typeof McpSignInCallbackParamsSchema
>;

export const McpSignInCallbackResultSchema = z.object({
  success: z.boolean(),
  message: z.string().max(1024),
});
export type McpSignInCallbackResult = z.infer<
  typeof McpSignInCallbackResultSchema
>;

export const McpSignInEndedParamsSchema = z.object({
  state: McpSignInStateSchema,
});

export const PairRequestParamsSchema = z.object({
  kind: z.enum(DEVICE_KINDS).optional(),
  proof: CanonicalMacSchema.optional(),
  name: z.string().min(1).max(120),
  platform: z.enum(DEVICE_PLATFORMS),
});
export type PairRequestParams = z.infer<typeof PairRequestParamsSchema>;

export const PairRequestResultSchema = z.object({
  approved: z.boolean(),
  name: z.string().min(1).max(120),
  platform: z.enum(DEVICE_PLATFORMS),
});
export type PairRequestResult = z.infer<typeof PairRequestResultSchema>;

export const PairRevokeParamsSchema = z.object({}).strict();
export type PairRevokeParams = z.infer<typeof PairRevokeParamsSchema>;

export const PairRevokeResultSchema = z.object({ revoked: z.literal(true) });
export type PairRevokeResult = z.infer<typeof PairRevokeResultSchema>;

const SecretNameSchema = z.string().regex(AGENT_SECRET_NAME_PATTERN);

export const SecretRequestSettleParamsSchema = z.discriminatedUnion('action', [
  z
    .object({
      action: z.literal('provide'),
      requestId: z.uuid(),
      values: z
        .record(
          SecretNameSchema,
          z.string().min(1).max(AGENT_SECRET_VALUE_MAX_LENGTH),
        )
        .refine((values) => Object.keys(values).length <= 10),
      useHeld: z.array(SecretNameSchema).max(10),
    })
    .strict(),
  z.object({ action: z.literal('decline'), requestId: z.uuid() }).strict(),
]);
export type SecretRequestSettleParams = z.infer<
  typeof SecretRequestSettleParamsSchema
>;

export const SecretRequestClosedReasonSchema = z.enum(['ended', 'answered']);
export type SecretRequestClosedReason = z.infer<
  typeof SecretRequestClosedReasonSchema
>;

export const SecretRequestSettleResultSchema = z
  .object({
    accepted: z.boolean(),
    error: z.string().max(500).optional(),
    reason: SecretRequestClosedReasonSchema.optional(),
  })
  .strict();
export type SecretRequestSettleResult = z.infer<
  typeof SecretRequestSettleResultSchema
>;

export const REMOTE_PROTOCOL_MISMATCH_CODE = 'remote_protocol_mismatch';

export const REMOTE_CORE_GATE_CODES = {
  controllerIncompatible: 'controller_incompatible',
  expiryRequired: 'expiry_required',
  staleClock: 'stale_clock',
  deliveryExpired: 'delivery_expired',
} as const;

export class RemoteProtocolMismatchError extends Error {
  readonly code = REMOTE_PROTOCOL_MISMATCH_CODE;
  constructor(message: string) {
    super(message);
    this.name = 'RemoteProtocolMismatchError';
  }
}

export const CONTROLLER_REFUSED_CODE = 'remote_controller_refused';

export class RemoteControllerRefusedError extends Error {
  readonly code = CONTROLLER_REFUSED_CODE;
  constructor(message: string) {
    super(message);
    this.name = 'RemoteControllerRefusedError';
  }
}

export const REMOTE_FILE_TOO_LARGE_CODE = 'remote_file_too_large';

export class RemoteFileTooLargeError extends Error {
  readonly code = REMOTE_FILE_TOO_LARGE_CODE;
  constructor() {
    super(REMOTE_FILE_OPEN_TOO_LARGE_MESSAGE);
    this.name = 'RemoteFileTooLargeError';
  }
}

export const UNKNOWN_METHOD_CODE = 'remote_unknown_method';

export function unknownMethodMessage(method: string): string {
  return `Unknown remote method ${method}.`;
}

export class UnknownRemoteMethodError extends Error {
  readonly code = UNKNOWN_METHOD_CODE;
  constructor(method: string) {
    super(unknownMethodMessage(method));
    this.name = 'UnknownRemoteMethodError';
  }
}

export const CHANNEL_UNAVAILABLE_CODE = 'remote_channel_unavailable';

export function channelUnavailableMessage(channel: string): string {
  return `"${channel}" is not available while controlling another computer.`;
}

export class RemoteChannelUnavailableError extends Error {
  readonly code = CHANNEL_UNAVAILABLE_CODE;
  constructor(channel: string) {
    super(channelUnavailableMessage(channel));
    this.name = 'RemoteChannelUnavailableError';
  }
}

export const ARGUMENTS_REFUSED_CODE = 'remote_arguments_refused';

export function argumentsRefusedMessage(channel: string): string {
  return `The computer refused the values sent on "${channel}".`;
}

export class RemoteArgumentsRefusedError extends Error {
  readonly code = ARGUMENTS_REFUSED_CODE;
  constructor(channel: string) {
    super(argumentsRefusedMessage(channel));
    this.name = 'RemoteArgumentsRefusedError';
  }
}

export function isChannelUnavailableRejection(
  error: unknown,
  channel: string,
): boolean {
  if (!(error instanceof Error)) return false;
  if ('code' in error && error.code === CHANNEL_UNAVAILABLE_CODE) return true;
  return error.message.includes(channelUnavailableMessage(channel));
}
