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

/**
 * Messages exchanged inside an encrypted session between a controlling
 * computer and the computer it controls.
 */
export const REMOTE_METHODS = {
  /** Controller → host: identify the host once the session opens. */
  hello: 'session.hello',
  /** Controller → host: run one tunneled IPC call. */
  invoke: 'ipc.invoke',
  /** Controller → host: store a file attached from the controller's disk. */
  uploadPut: 'upload.put',
  /**
   * Controller → host: read part of a host file the controller opens in its
   * own default app. Hosts released before it answer with an unknown-method
   * error, which the controller treats as "not supported".
   */
  fileRead: 'file.read',
  /**
   * Controller → host, desktop sessions that negotiated web preview: serve
   * one of the host's HTML files, with its folder, to this controller's
   * preview tabs (CAN-8743). Hosts released before it answer with an
   * unknown-method error, and the controller copies the file as before.
   */
  previewHtmlFile: 'preview.html-file',
  /** Host → controller: show a picker for a handler's file dialog. */
  dialogOpen: 'dialog.open',
  /**
   * Host → controller: show, create hidden, or hide the controller's App
   * Advisor window for the host.
   */
  appAdvisorWindow: 'appAdvisor.window',
  /**
   * Host → controller: open an account proxy sign-in page in the
   * controller's browser and catch its redirect on the controller's loopback
   * port. Controllers released before it answer with an unknown-method
   * error, and the host asks the user to update or sign in on the host.
   */
  accountProxySignInOpen: 'account-proxy.sign-in.open',
  /** Controller → host: the redirect caught for that sign-in. */
  accountProxySignInCallback: 'account-proxy.sign-in.callback',
  /**
   * Host → controller, desktop sessions whose hello carried
   * `features.mcpSignIn`: open an MCP server's sign-in page in the
   * controller's browser and catch its redirect on the controller's loopback
   * port (CAN-7788). The host keeps the PKCE verifier and the tokens.
   */
  mcpSignInOpen: 'mcp.oauth.sign-in.open',
  /** Controller → host: the redirect caught for that MCP sign-in. */
  mcpSignInCallback: 'mcp.oauth.sign-in.callback',
  /** Controller → host, pairing sessions only: ask to be allowed in. */
  pairRequest: 'pair.request',
  /**
   * Controller → host, control sessions: remove the caller's own pairing (a
   * delegated hosted session removes the root it is attributed to) and end
   * its sessions. Hosts advertise it with `features.pairRevoke`; older hosts
   * answer with an unknown-method error.
   */
  pairRevoke: 'pair.revoke',
  /**
   * Controller → host, browser and mobile control sessions: answer a waiting
   * RequestSecrets form with values, or decline it. Values travel only in
   * this method, never on a tunneled channel or a question answer. Hosts
   * advertise it with `features.secretRequestSettle`; older hosts answer
   * with an unknown-method error.
   */
  secretRequestSettle: 'secret-request.settle',
  /**
   * Controller → host: run one core operation the host lists in its hello
   * `coreOperations`. Served before the protocol check: the operation's own
   * version is the contract. Hosts released before it answer with an
   * unknown-method error.
   */
  coreCall: 'core.call',
  /** Controller → host: open a listed core stream; items come as `core.event`. */
  coreSubscribe: 'core.subscribe',
  /** Controller → host: close a stream opened with `core.subscribe`. */
  coreUnsubscribe: 'core.unsubscribe',
  /**
   * Controller → host, where hello carried `clock`: read the session clock
   * again, as after the controller's own sleep (CAN-4182). Hosts released
   * before it answer with an unknown-method error.
   */
  sessionClock: 'session.clock',
  /**
   * Controller → host, desktop controllers only: open one byte stream to a
   * TCP address on the host. Its bytes then travel as `tunnel.*` events
   * (docs/remote-control-protocol.md, "Tunnel streams"). Hosts released
   * before it answer with an unknown-method error.
   */
  tunnelOpen: 'tunnel.open',
} as const;

export const REMOTE_EVENTS = {
  /** Host → controller: stop listening for an account proxy sign-in. */
  accountProxySignInEnded: 'account-proxy.sign-in.ended',
  /** Host → controller: stop catching the redirect for that MCP sign-in. */
  mcpSignInEnded: 'mcp.oauth.sign-in.ended',
  /** Controller → host: fire-and-forget IPC send. */
  ipcSend: 'ipc.send',
  /** Host → controller: a push the host's main sent toward its renderers. */
  push: 'ipc.push',
  /**
   * Host → controller, right before the host closes the session on purpose,
   * so the controller does not reconnect on its own.
   */
  ended: 'session.ended',
  /**
   * Controller → host: the controller's App Advisor window for the host
   * opened, closed, gained or lost focus.
   */
  appAdvisorWindowState: 'appAdvisor.windowState',
  /** Host → controller: one frame of a core stream. */
  coreEvent: 'core.event',
  /** Both ways: bytes of one tunnel stream, sent only against credit. */
  tunnelData: 'tunnel.data',
  /** Both ways: the receiver took this many bytes of a tunnel stream. */
  tunnelCredit: 'tunnel.credit',
  /** Both ways: the sender will send no more bytes on a tunnel stream. */
  tunnelEnd: 'tunnel.end',
  /** Both ways: a tunnel stream is abandoned in both directions. */
  tunnelReset: 'tunnel.reset',
} as const;

/**
 * Version of the contract between a controlling computer and the computer it
 * controls: the session messages in this file and the shapes of every
 * tunneled IPC channel. The window showing another computer runs this
 * computer's renderer against the other computer's handlers, so two computers
 * may connect only when this matches.
 *
 * Bump it in any change that an older peer would misread: a tunneled
 * channel's arguments, result or push payload changing incompatibly, a channel
 * a controller now relies on being removed or renamed, or a session message
 * changing. Additive changes an older peer tolerates do not need a bump.
 * Version 1 is every release before this check. After a bump, run
 * `pnpm run remote-control:contract:write`; see docs/remote-control-protocol.md.
 */
export const REMOTE_PROTOCOL_VERSION = 34;

/**
 * The first protocol a host takes a delivery row's `editToken` at (CAN-8815).
 * Its validators accept exact field sets, so an older host refuses a command
 * that carries one: a browser sends it only to a host at this version or
 * later. A desktop controller goes by the `deliveryEditTokens` capability.
 */
export const DELIVERY_EDIT_TOKEN_PROTOCOL_VERSION = 31;

/**
 * The first protocol a desktop controller reads `refusedSend` at: a send the
 * host refused before saving anything, whose draft it hands back. It merged
 * on 2026-11-13 while the protocol was 20, and 21 followed it, so every
 * desktop at 21 or later reads it. Mobile and browser controllers don't, so
 * a refusal reaches them as a failed call instead (CAN-8169).
 */
export const DESKTOP_SEND_REFUSAL_MIN_PROTOCOL_VERSION = 21;

/**
 * The oldest host protocol the web's browser and hosted controllers accept,
 * sent as `session.hello.controller.minVersion`. It is separate from
 * `REMOTE_PROTOCOL_VERSION` because the web deploys ahead of the desktops it
 * controls: many bumps change only what a desktop controller reads, such as
 * a Labs snapshot key, and holding the web to its own version locked it out
 * of every desktop one release behind.
 *
 * What pins it, so a bump's author can tell whether the floor must move:
 * - 29 (worktree UUID identity): worktree rows carry `uuid` and `displayName`
 *   instead of `id`, and worktree IDs are UUIDs. The web reads and sends that
 *   shape; an older host would answer with name-keyed rows it then misreads.
 * - 19 (CAN-6187): `pipelines:execute`, a browser channel, takes `targetId`.
 *   An older host ignores it and would run a cloud run on that computer.
 * - 17: controller profiles. Host features (`controllerProfiles`,
 *   `pairingProof`, `hostedDelegation`) are checked separately.
 *
 * Raise it only when a host below the new floor would misread or mishandle
 * what the web sends or relies on, and add the reason above; never just
 * because `REMOTE_PROTOCOL_VERSION` went up. It never exceeds
 * `REMOTE_PROTOCOL_VERSION` (docs/remote-control-protocol.md, "The web
 * controller floor").
 */
export const WEB_CONTROLLER_MIN_PROTOCOL_VERSION = 29;

/**
 * The `session.hello.controller.mode` of a desktop controller in one-window
 * mode (CAN-7758): the main window following several paired computers. Such a
 * controller is admitted from a version floor and served only
 * `ONE_WINDOW_CONTROLLER_CHANNELS`. A desktop controller without a mode is the
 * separate window per computer: exact protocol match and the full tunnel.
 */
export const DESKTOP_ONE_WINDOW_MODE = 'one-window';

/**
 * The oldest protocol a one-window desktop controller and host work with,
 * checked both ways: the controller sends it as
 * `session.hello.controller.minVersion` and accepts no host below it, and a
 * host serves no one-window controller below it. Below the floor the host
 * serves only `REMOTE_CORE_OPERATIONS`, so the newer side can update the older
 * one.
 *
 * What pins it, so a bump's author can tell whether the floor must move:
 * - 29 (CAN-8003): worktree IDs become UUIDs. A computer on 28 or below
 *   sends worktree names, and keeps them across a reconnect; a freed name can
 *   name another worktree's checkout folder here.
 * - 26 (CAN-7758): one-window mode itself. A host on 25 or below has no
 *   one-window profile and refuses a desktop controller on another protocol.
 *
 * Raise it only when a host or controller below the new floor would misread
 * or mishandle a channel on the one-window list, and no capability or channel
 * refusal already covers it; add the reason above. Never raise it just
 * because `REMOTE_PROTOCOL_VERSION` went up. It never exceeds
 * `REMOTE_PROTOCOL_VERSION` (docs/remote-control-protocol.md, "One-window
 * desktop controllers"). `check:remote-control-controller-shapes` accepts an
 * incompatible change to the list only with the floor raised and a reason
 * line for the new floor (CAN-7763).
 */
export const DESKTOP_ONE_WINDOW_MIN_PROTOCOL_VERSION = 29;

/** What a computer runs, as the other computer of a session sees it. */
export const RemoteVersionSchema = z.object({
  protocolVersion: z.number().int().positive(),
  /** Shown to the user only; compatibility follows `protocolVersion`. */
  appVersion: z.string().min(1).max(64),
});
export type RemoteVersion = z.infer<typeof RemoteVersionSchema>;

/**
 * Session transport features, offered in the controller's hello and
 * accepted in the host's answer. `resume: 1` is session resume across relay
 * drops (docs/remote-control-protocol.md, "Session resume"). Optional and
 * stripped by older peers, so it needs no protocol bump.
 */
export const REMOTE_TRANSPORT_RESUME_VERSION = 1;
export const RemoteTransportFeaturesSchema = z.object({
  resume: z.number().int().positive().optional(),
});
export type RemoteTransportFeatures = z.infer<
  typeof RemoteTransportFeaturesSchema
>;

/**
 * Returns the remainder of a Persistent slash prompt, including an empty
 * string when it needs a prompt. Callers must first identify a Codex send.
 */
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

/** Public wire sends may omit their source. The chat host verifies attribution. */
// The paired retry adapter already uses this ID namespace. A retry can
// resend literal queue text under a fresh ID, even after switching models.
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

/** Browser worktree sends inherit the tab's route instead of naming it. */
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

/** Match only the selected tab, never the active tab of the other computer. */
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

/**
 * A send's arguments without its steer request (`sendWhileRunning` and
 * `steerTurnId`, CAN-10289), for a host that did not announce it: the
 * message then goes as a plain send, which queues behind the running turn.
 * Anything else is returned unchanged.
 */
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

/** Detect Persistent settings or a known Codex send before crossing a legacy wire. */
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

/** Controller → host: the controller's version, checked before any call. */
export const HelloParamsSchema = z.object({
  version: RemoteVersionSchema,
  controller: z
    .object({
      kind: z.enum(DEVICE_KINDS),
      minVersion: z.number().int().min(1),
      /**
       * How a desktop controller uses the session: `DESKTOP_ONE_WINDOW_MODE`,
       * or absent for the separate window per computer. Hosts answer a mode
       * they do not know as incompatible and refuse any mode on another kind.
       * Hosts released before it strip the field, so they hold the controller
       * to the exact match.
       */
      mode: z.string().min(1).max(64).optional(),
    })
    .optional(),
  transport: RemoteTransportFeaturesSchema.optional(),
  /** This controller understands the exact worktree-base catalogue. */
  exactWorktreeBaseBranch: z.boolean().optional(),
  /** This controller parses `reason` in a `secret-request.settle` result. */
  secretRequestSettleReason: z.boolean().optional(),
  /** This controller understands the native Codex Persistent effort. */
  codexPersistentEffort: z.boolean().optional(),
  /** This controller can carry web preview traffic as tunnel streams. */
  webPreview: z.object({ version: z.number().int().positive() }).optional(),
  /**
   * This controller stamps an `expiry` on its core calls beyond
   * `REMOTE_CORE_OPERATIONS` (CAN-4182). Without it the host refuses them.
   */
  expiries: z.boolean().optional(),
  /**
   * This controller sends a channel over `core.call` when the host lists the
   * channel's operation (CAN-8398 2b), so the host refuses that channel to
   * the session. Hosts released before it strip the field.
   */
  coreCalls: z.boolean().optional(),
});
export type HelloParams = z.infer<typeof HelloParamsSchema>;

/**
 * The host's session clock (CAN-4182): monotonic milliseconds valid for this
 * session only, and a generation the host bumps when it notices it slept or
 * its wall clock stepped. An expiry stamped on another generation is stale.
 */
export const SessionClockReadingSchema = z.object({
  reading: z.number().finite().nonnegative(),
  generation: z.number().int().positive(),
});
export type SessionClockReading = z.infer<typeof SessionClockReadingSchema>;

/**
 * Tunnel streams: TCP-like byte streams carried side by side over one
 * control session (docs/remote-control-protocol.md, "Tunnel streams").
 * Version 1 fixes the limits below; a host advertises its own stream count
 * and window in `features.webPreview`.
 */
export const REMOTE_TUNNEL_VERSION = 1;
/** Largest `tunnel.data` payload, so each one seals into a single fragment. */
export const TUNNEL_MAX_CHUNK_BYTES = 32 * 1024;
/** Bytes a sender may have uncredited on one stream. */
export const TUNNEL_INITIAL_WINDOW_BYTES = 256 * 1024;
/**
 * Bytes a sender may have uncredited across every stream of a session. Far
 * below the 16 MiB re-send buffer, so a session carrying streams can still
 * resume after a relay drop.
 */
export const TUNNEL_SESSION_WINDOW_BYTES = 4 * 1024 * 1024;
/** Streams a host keeps open for one session, dialing ones included. */
export const TUNNEL_MAX_STREAMS = 256;
export const TUNNEL_MAX_STREAM_ID = 0xffff_ffff;
const TUNNEL_MAX_HOST_LENGTH = 253;

export const TunnelStreamIdSchema = z
  .number()
  .int()
  .min(1)
  .max(TUNNEL_MAX_STREAM_ID);

/**
 * Where a stream's destination is, as the controller classified it before
 * opening. `loopback` is only `localhost`, `*.localhost` (any trailing dot
 * removed), `127.0.0.0/8` and `::1`; `lan` is a private network address.
 * The host refuses with `policy` an open whose resolved address is not of
 * its class.
 */
export const TUNNEL_DESTINATION_CLASSES = ['loopback', 'lan'] as const;
export type TunnelDestinationClass =
  (typeof TUNNEL_DESTINATION_CLASSES)[number];

export const TunnelOpenParamsSchema = z.object({
  /** Chosen by the controller; larger than every id it used before. */
  streamId: TunnelStreamIdSchema,
  host: z.string().min(1).max(TUNNEL_MAX_HOST_LENGTH),
  port: z.number().int().min(1).max(65535),
  class: z.enum(TUNNEL_DESTINATION_CLASSES),
  /** The bytes are TLS, so they are sent uncompressed. */
  tls: z.boolean().optional(),
});
export type TunnelOpenParams = z.infer<typeof TunnelOpenParamsSchema>;

export const TUNNEL_OPEN_FAILURE_CODES = [
  /** Nothing accepted the connection at that address. */
  'refused',
  /** The name did not resolve, or the address did not answer in time. */
  'unreachable',
  /** The host's policy does not allow that destination. */
  'policy',
  /** Too many streams are open on this session. */
  'limit',
  /** The host does not carry tunnel streams for this controller now. */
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
  /** The sender's side closed the stream before both directions ended. */
  'cancelled',
  /** The socket behind the stream failed. */
  'error',
  /** A malformed or out-of-order message for the stream. */
  'protocol',
  /** More bytes arrived than the receiver had credited. */
  'flow_control',
] as const;
export type TunnelResetCode = (typeof TUNNEL_RESET_CODES)[number];

export const TunnelResetParamsSchema = z.object({
  streamId: TunnelStreamIdSchema,
  code: z.enum(TUNNEL_RESET_CODES),
});
export type TunnelResetParams = z.infer<typeof TunnelResetParamsSchema>;

/** What a host that carries tunnel streams advertises in its hello. */
export const WebPreviewHostFeatureSchema = z.object({
  version: z.number().int().positive(),
  maxStreams: z.number().int().min(1).max(TUNNEL_MAX_STREAMS),
  initialWindowBytes: z
    .number()
    .int()
    .min(TUNNEL_MAX_CHUNK_BYTES)
    .max(TUNNEL_SESSION_WINDOW_BYTES),
  /** The host also lets streams reach its private network addresses. */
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

/**
 * When the controller stops waiting for a call, as an absolute time on the
 * host's session clock (CAN-4182). Required on every call or stream beyond
 * `REMOTE_CORE_OPERATIONS`, which run with no forwarded deadline.
 */
export const CoreCallExpirySchema = z.object({
  at: z.number().finite().nonnegative(),
  generation: z.number().int().positive(),
});

/**
 * A tunneled call or send, and a push. `surface` names the controller's
 * window: a call's sender, a push's only recipient. A call without one comes
 * from the main window; a push without one goes to every window.
 */
export const InvokeParamsSchema = z.object({
  channel: z.string().min(1).max(256),
  args: z.array(z.unknown()),
  surface: RemoteSurfaceSchema.optional(),
});

/** Optional browser catalog Add correlation, not a grant or install input. */
export const PluginInstallRefreshTokenSchema = z.uuidv4();

export const PluginInstallRefreshNoticeSchema = z.object({
  installRefreshToken: PluginInstallRefreshTokenSchema,
});
export type PluginInstallRefreshNotice = z.infer<
  typeof PluginInstallRefreshNoticeSchema
>;

/** Old peers strip this optional field; invalid metadata is ignored. */
export const InvokeRequestParamsSchema = InvokeParamsSchema.extend({
  installRefreshToken:
    PluginInstallRefreshTokenSchema.optional().catch(undefined),
  /**
   * A paired window's call deadline on the host's session clock, as on a
   * core call (CAN-9276). Hosts that predate it strip it and run the call
   * as before.
   */
  expiry: CoreCallExpirySchema.optional().catch(undefined),
});

export const AppAdvisorWindowParamsSchema = z.object({
  /** `focus_main` brings forward the window showing this computer. */
  action: z.enum(['open', 'ensure', 'close', 'focus_main']),
  focus: z.boolean().optional(),
  /** Reveal without taking focus from another app. */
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

/**
 * Bytes one `file.read` returns at most. Each read is one session message,
 * and the controller asks for the next part only after storing this one.
 */
export const REMOTE_FILE_READ_CHUNK_BYTES = 4 * 1024 * 1024;

/** Largest host file a controller copies to open in its own default app. */
export const REMOTE_FILE_OPEN_MAX_BYTES = 240 * 1024 * 1024;

export const REMOTE_FILE_OPEN_TOO_LARGE_MESSAGE =
  'File is too large to open from the other computer.';

/** The file a remote window asked to open, as `file:open-external` names it. */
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
  /** The file's own name, after symbolic links are followed. */
  fileName: z.string().min(1).max(1024),
  sizeBytes: z.number().int().nonnegative(),
  modifiedAtMs: z.number(),
  bytes: z.instanceof(Uint8Array),
});
export type FileReadResult = z.infer<typeof FileReadResultSchema>;

/** The HTML file a remote window opens; it must name its project. */
export const PreviewHtmlFileParamsSchema = z.strictObject({
  absolutePath: z.string().min(1).max(4096),
  projectId: z.string().min(1).max(256),
  worktreeId: z.string().min(1).max(256),
});
export type PreviewHtmlFileParams = z.infer<typeof PreviewHtmlFileParamsSchema>;

/**
 * Where the host serves it: a name and port on its loopback, which only this
 * controller's preview tunnel may dial, and the page's token-prefixed path.
 */
export const PreviewHtmlFileResultSchema = z.strictObject({
  /** `h-<hex>.localhost`: the page's own origin, which preview dials as loopback. */
  host: z.string().regex(/^h-[0-9a-f]{32}\.localhost$/),
  port: z.number().int().min(1).max(65535),
  path: z
    .string()
    .regex(/^\/[\w-]{43}\/[^/]/)
    .max(2048),
});
export type PreviewHtmlFileResult = z.infer<typeof PreviewHtmlFileResultSchema>;

/**
 * The core operations a host serves over any session, before the protocol
 * check, and their versions. A paired computer on another protocol can still
 * read and drive this computer's updates. Changes here are additive only:
 * an operation leaves the list only when its version is retired.
 */
export const REMOTE_CORE_OPERATIONS = {
  'core.update.status.get': 1,
  'core.update.events': 1,
  'core.update.check': 1,
  'core.update.download': 1,
  'core.update.apply': 1,
  'core.update.apply.cancel': 1,
} as const;
export type RemoteCoreOperation = keyof typeof REMOTE_CORE_OPERATIONS;

/**
 * The core operations a host serves a browser controller (CAN-8398 1a, and
 * search in 1c): the file tree reads, as its `remote-device:<id>` principal
 * with exactly `worker.filesystem.read`. Unlike `REMOTE_CORE_OPERATIONS` they
 * all meet the per-call gate. Search runs in `name` mode with no preview and
 * patterns only in the bounded search glob grammar (CAN-8946), and link
 * resolution in `transcript` mode only.
 */
export const REMOTE_BROWSER_CORE_OPERATIONS = {
  'worker.filesystem.roots.list': 1,
  'worker.filesystem.directory.list': 1,
  'worker.filesystem.search': 1,
  'worker.filesystem.link.resolve': 1,
} as const;

/**
 * The longest a host runs a forwarded gated call: its deadline is the
 * controller's expiry or this, whichever comes first, so a far-off expiry
 * never holds a call longer. The daemon files route's own default.
 */
export const REMOTE_CORE_DEFAULT_DEADLINE_MS = 30_000;

export const HelloResultSchema = z.object({
  name: z.string(),
  platform: z.enum(DEVICE_PLATFORMS),
  appVersion: z.string(),
  /** Missing from hosts that predate the version check. */
  version: RemoteVersionSchema.optional(),
  /** Missing from hosts that serve no core operations over the session. */
  coreOperations: z
    .record(z.string().min(1).max(256), z.number().int().positive())
    .optional(),
  features: z
    .object({
      controllerProfiles: z.boolean(),
      pairingProof: z.boolean(),
      hostedDelegation: z.boolean(),
      /** The host serves `pair.revoke`. Absent means unsupported. */
      pairRevoke: z.boolean().optional(),
      archiveScheduleImpact: z.boolean().optional(),
      /**
       * The host serves a browser `activity:read-chat-workflow-run`, a chat's
       * workflow run by its ids (CAN-9286). Absent means unsupported.
       */
      chatWorkflowRuns: z.boolean().optional(),
      /**
       * The host serves a browser
       * `activity:read-chat-workflow-agent-transcript`, a workflow agent's
       * transcript by its chat's ids (CAN-9286). Absent means unsupported.
       */
      chatWorkflowAgentTranscripts: z.boolean().optional(),
      /**
       * The host serves `slack-interest:list-terms` and
       * `slack-interest:remove-term`, an agent's Slack interest terms
       * (CAN-9847). Absent means unsupported.
       */
      slackInterestTerms: z.boolean().optional(),
      /**
       * The host takes a browser plan approval's `expectedTrackedPlanRevision`
       * guard (CAN-9483). Absent means unsupported: send it without.
       */
      planApprovalRevision: z.boolean().optional(),
      /**
       * The host takes a file by its root and a path inside it, without this
       * computer's path (CAN-8398 R-a): a scoped `file:read-content` naming
       * only `file`, and a `chat.send_message` mention naming `file` instead of
       * `absolutePath`. Absent means the controller sends host paths.
       */
      rootRelativeFiles: z.boolean().optional(),
      /**
       * Beyond rootRelativeFiles (CAN-8398 R-a2): a mention by root and path
       * is contained by real path, so an in-root link resolves, and one that
       * can't be resolved is dropped alone instead of failing the send; a
       * `chat:send-message` mention may name `file`; and a shared container
       * viewer read may name only `file`. Absent means an R-a host: mention by
       * path, or expect a whole-send refusal.
       */
      rootRelativeReferences: z.boolean().optional(),
      /**
       * The host serves `secret-request.settle` to this controller. Absent
       * means unsupported.
       */
      secretRequestSettle: z.boolean().optional(),
      /** Both peers support explicit local:/remote: worktree base refs. */
      exactWorktreeBaseBranch: z.boolean().optional(),
      /** Both peers support the native Codex Persistent effort. */
      codexPersistentEffort: z.boolean().optional(),
      /** The host honors typed steer intent in sends (chat_send_steer_intent_v1). */
      chatSendSteerIntent: z.boolean().optional(),
      /**
       * The host serves Bot targets to this controller (CAN-7400): the
       * `bots:list` registry read and Orchestrator operations addressed to a
       * Bot's project. A property of the build, not of the Bots experiment:
       * whether Bots are on now comes from the registry read. Absent means
       * the host serves only the default Bot.
       */
      bots: z.boolean().optional(),
      /**
       * The host serves Archive and Unarchive of a custom Bot to this
       * controller (CAN-8299): `bots:archive`, `bots:unarchive` and
       * `bots:archive-progress`. An archive stops all of the Bot's activity
       * first and archives it only when all of it stopped. A property of the
       * build, sent only with `bots`. Absent means the controller sends no
       * archive request.
       */
      botsArchive: z.boolean().optional(),
      /**
       * The host serves `organization-suggested-bots:list` and its cue to
       * this browser (CAN-9877). Absent means unsupported.
       */
      suggestedBots: z.boolean().optional(),
      /**
       * The host serves `bots:triggers:read` to this browser (CAN-10466).
       * Absent means unsupported.
       */
      botTriggers: z.boolean().optional(),
      /**
       * The host serves `bots:schedules:read` to this browser (CAN-10512).
       * Absent means unsupported.
       */
      botSchedules: z.boolean().optional(),
      /**
       * The host serves `bots:work:read` to this browser (Bot work). Absent
       * means unsupported.
       */
      botWork: z.boolean().optional(),
      /**
       * The host queues an imported plan's instruction for the chat named by
       * `tracked-plans:import`'s `originChatId`, and serves its
       * `alreadyTrackedPlanId` (CAN-9225). Absent means the controller sends
       * neither.
       */
      planImportInstruction: z.boolean().optional(),
      /**
       * The host carries web preview tunnel streams for this controller.
       * Absent means unsupported.
       */
      webPreview: WebPreviewHostFeatureSchema.optional(),
      /**
       * The host serves conversational voice calls to this controller
       * (`voice-call:signal`, `voice-call:event`): a phone's calls (CAN-8470)
       * and web Remote Control's voice mode (CAN-8620). Sent to mobile and
       * browser controllers only, and only while the host has calls turned
       * on. Absent means unsupported.
       */
      voiceCall: z.boolean().optional(),
      /**
       * The host admitted this desktop controller in one-window mode and
       * serves it the channels of these capabilities only
       * (`ONE_WINDOW_CAPABILITY_CHANNELS`). Absent means the host does not
       * know the mode: at the same protocol it serves the full tunnel.
       */
      oneWindow: z
        .object({
          capabilities: z.array(z.string().min(1).max(64)).max(256),
        })
        .optional(),
      /**
       * A desktop controller may start an MCP server's sign-in here
       * (CAN-7788): the host opens the page in the controller's browser
       * with `mcp.oauth.sign-in.open`. Absent means the host refuses the
       * start, and the controller asks for the host to be updated.
       */
      mcpSignIn: z.boolean().optional(),
    })
    .optional(),
  /** The transport features the host accepted from the hello's offer. */
  transport: RemoteTransportFeaturesSchema.optional(),
  /** The session clock; missing from hosts that predate CAN-4182. */
  clock: SessionClockReadingSchema.optional(),
  /**
   * The name the person gave this computer's Orchestrator (CAN-10102), for
   * a phone that shows it in place of "Orchestrator". Only the name, never
   * the Bot record: a phone has no Bot registry read. Per chat, a phone gets
   * a display-only identity on `chat:get-state` instead
   * (`RemoteChatBotIdentity`). Sent to an admitted mobile
   * controller only, and only for a custom name. Absent means
   * "Orchestrator", including from hosts that predate it. Bounded as a
   * stored Bot name is.
   */
  orchestratorName: BotNameSchema.optional(),
  /**
   * The avatar the person picked for this computer's Orchestrator
   * (CAN-10020), for a phone that draws it in place of the default mark
   * wherever it names the Orchestrator. Sent to an admitted mobile
   * controller only, and only for an icon or emoji: an image avatar is
   * omitted, as `RemoteChatBotIdentity` sends none, and the phone keeps the
   * default mark. Absent means the default mark, including from hosts that
   * predate it.
   */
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

/**
 * A core operation's outcome. Errors travel as their typed payload, so a
 * controller branches on `kind` and `code` as a local caller would.
 */
export const CoreCallResultSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), result: z.unknown() }),
  z.object({
    ok: z.literal(false),
    error: z.object({
      kind: z.string().min(1).max(64),
      message: z.string().max(8192),
      code: z.string().max(512).optional(),
      details: z.unknown().optional(),
      /** When and how to retry; hosts before it leave it out. */
      retry: CanopyRetryDirectiveSchema.optional(),
    }),
  }),
]);
export type CoreCallResult = z.infer<typeof CoreCallResultSchema>;

export const CoreSubscribeParamsSchema = CoreCallParamsSchema.extend({
  /** Chosen by the controller; names the stream in every `core.event`. */
  subscriptionKey: z.string().min(1).max(128),
});
export type CoreSubscribeParams = z.infer<typeof CoreSubscribeParamsSchema>;

export const CoreUnsubscribeParamsSchema = z.object({
  subscriptionKey: z.string().min(1).max(128),
});

/** One dispatcher frame: an item with its cursor, or the stream's end. */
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

/** An MCP sign-in's OAuth `state`: 16 random bytes, base64url. */
/** A sign-in's state, or the id of the start that asked for it. */
export const McpSignInStateSchema = z.string().regex(/^[A-Za-z0-9_-]{22}$/);

export const McpSignInOpenParamsSchema = z.object({
  serverId: z.string().min(1).max(256),
  authorizeUrl: z.string().min(1).max(8192),
  redirectUri: z.string().min(1).max(512),
  state: McpSignInStateSchema,
  /** The controller's id for the start this page answers. */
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

/** The host's answer, shown on the controller's callback page. */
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

/** `pair.revoke` takes no parameters. */
export const PairRevokeParamsSchema = z.object({}).strict();
export type PairRevokeParams = z.infer<typeof PairRevokeParamsSchema>;

export const PairRevokeResultSchema = z.object({ revoked: z.literal(true) });
export type PairRevokeResult = z.infer<typeof PairRevokeResultSchema>;

const SecretNameSchema = z.string().regex(AGENT_SECRET_NAME_PATTERN);

/**
 * `secret-request.settle`: a person's answer to one waiting RequestSecrets
 * form, from a paired browser or phone. `values` holds the entered values by
 * name; `useHeld` names values the chat already holds. There is no scope:
 * the host keeps paired answers for the chat only. The host validates them
 * against the waiting request exactly as it does the local form's.
 */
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

/**
 * Why a request can no longer take an answer: it `ended` (stopped, timed out
 * or gone) or was already `answered`.
 */
export const SecretRequestClosedReasonSchema = z.enum(['ended', 'answered']);
export type SecretRequestClosedReason = z.infer<
  typeof SecretRequestClosedReasonSchema
>;

/**
 * Whether the host took the answer; `error` never echoes a value. `reason`
 * goes only to a controller that set `secretRequestSettleReason` in hello,
 * since older controllers parse this strictly.
 */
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

/**
 * The per-call gate's refusals of a core call or stream beyond
 * `REMOTE_CORE_OPERATIONS` (CAN-4182), as `code` on a `core.call` error. A
 * client acts on the code, never on the message.
 */
export const REMOTE_CORE_GATE_CODES = {
  /** Its hello was not compatible, or did not announce expiries: upgrade. */
  controllerIncompatible: 'controller_incompatible',
  /** No expiry: a client bug, never retried. */
  expiryRequired: 'expiry_required',
  /** Stamped on an older clock generation: read `session.clock`, resend. */
  staleClock: 'stale_clock',
  /** The expiry passed before the host could send it on: final. */
  deliveryExpired: 'delivery_expired',
} as const;

/** A host refusing a controller on another protocol version. */
export class RemoteProtocolMismatchError extends Error {
  readonly code = REMOTE_PROTOCOL_MISMATCH_CODE;
  constructor(message: string) {
    super(message);
    this.name = 'RemoteProtocolMismatchError';
  }
}

export const CONTROLLER_REFUSED_CODE = 'remote_controller_refused';

/**
 * A host refusing a hello whose `controller` profile does not match the kind
 * the relay authenticated, or a method the controller's profile excludes.
 */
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

/**
 * Keep this text unchanged: older hosts send it, and
 * `isChannelUnavailableRejection` matches it when Electron drops the code.
 */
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

/**
 * Keep this text unchanged: controllers may match it when a transport drops
 * the code. It never matches {@link isChannelUnavailableRejection}.
 */
export function argumentsRefusedMessage(channel: string): string {
  return `The computer refused the values sent on "${channel}".`;
}

/**
 * A host refusing a browser's harness setup or installed-item status call
 * on a served channel because the arguments fail the channel's browser
 * policy (`browserInvocationAllowed`). A missing channel stays
 * {@link RemoteChannelUnavailableError}, so only that one reads as an older
 * computer. Other channels' argument policies still answer
 * `remote_channel_unavailable`, as their contracts say, and so do hosts from
 * before this code.
 */
export class RemoteArgumentsRefusedError extends Error {
  readonly code = ARGUMENTS_REFUSED_CODE;
  constructor(channel: string) {
    super(argumentsRefusedMessage(channel));
    this.name = 'RemoteArgumentsRefusedError';
  }
}

/**
 * Whether `error` is a host's refusal of `channel`. A direct transport keeps
 * the refusal's `code`; a desktop remote window's invoke loses it in
 * Electron's IPC wrapper but keeps the fixed text, which names the channel.
 * Apply it only to the rejection of that channel's own invoke.
 */
export function isChannelUnavailableRejection(
  error: unknown,
  channel: string,
): boolean {
  if (!(error instanceof Error)) return false;
  if ('code' in error && error.code === CHANNEL_UNAVAILABLE_CODE) return true;
  return error.message.includes(channelUnavailableMessage(channel));
}
