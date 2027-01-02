import { REMOTE_IPC_CHANNELS } from '@canopy/protocol/remote-control/channels';
import { createHash, verify } from 'node:crypto';
import {
  parseExternalAgentSender,
  type ExternalAgentSender,
} from '@canopy/protocol/remote-control/shell/external-agent-sender';
import {
  REMOTE_CONTROL_FILE_READ_RANGE_CHANNEL,
  fileReadRangeArgsAllowed,
} from '@canopy/protocol/remote-control/file-read-range';
import {
  isBotDecisionChannel,
  mobileBotDecisionArgsAllowed,
} from '@canopy/protocol/remote-control/bot-decisions';
import {
  DEVICE_RELAY_FEATURE_DEVICE_KIND,
  deviceKindOrDefault,
  type DeviceKind,
  type DeviceRelayDeviceInfo,
} from '@canopy/protocol/device-relay';
import {
  BROWSER_CONTROLLER_CHANNELS,
  HOSTED_CONTROLLER_CHANNELS,
  MOBILE_CONTROLLER_CHANNELS,
  REMOTE_MEMBER_CHANNELS,
  browserInvocationAllowed,
  hostedInvocationAllowed,
  mobileImageBlockReadAllowed,
  mobileToolOutputReadAllowed,
  mobileVisualReadAllowed,
  oneWindowChannelAllowed,
  oneWindowInvocationAllowed,
  oneWindowSendAllowed,
  scopedFileReadAllowed,
  type HostedInvocationProfile,
} from '@canopy/protocol/remote-control/channels';
import {
  DESKTOP_ONE_WINDOW_MIN_PROTOCOL_VERSION,
  DESKTOP_ONE_WINDOW_MODE,
  HOSTED_DELEGATION_MAX_MS,
  type REMOTE_BROWSER_CORE_OPERATIONS,
  VOICE_CALL_EVENT_CHANNEL,
  VOICE_CALL_SIGNAL_CHANNEL,
  decodeCanonicalBase64url,
  hostedDelegationSigningBytes,
  type HostedFirstPartyClient,
  type HelloParams,
  type HelloResult,
  type HostedDelegation,
  type RemoteVersion,
} from '@canopy/protocol/remote-control';
import type {
  ClaudeModSurfaceCommand,
  ClaudeModSurfaceUpdate,
} from '@canopy/protocol/extension-ui';
import type { RemoteChannelDisposition } from '@canopy/desktop-shared/remote-control/channel-dispositions';
import {
  IPC_CHANNELS,
  isPromptSuggestionEventData,
  type ChatInterestDeclaration,
} from '@canopy/desktop-shared/types';
import { importEd25519PublicKey } from '../crypto/device-key';

export const HOST_FEATURES: NonNullable<HelloResult['features']> = {
  controllerProfiles: true,
  pairingProof: true,
  hostedDelegation: true,
  pairRevoke: true,
};

const NON_DESKTOP_CHANNELS: ReadonlySet<string> = new Set([
  VOICE_CALL_SIGNAL_CHANNEL,
  VOICE_CALL_EVENT_CHANNEL,
  REMOTE_IPC_CHANNELS.organizationSuggestedBotsList,
  REMOTE_IPC_CHANNELS.organizationSuggestedBotsChanged,
  IPC_CHANNELS.botsChanged,
  REMOTE_IPC_CHANNELS.botsTriggersRead,
  REMOTE_IPC_CHANNELS.botsSchedulesRead,
  REMOTE_IPC_CHANNELS.botWorkRead,
  REMOTE_IPC_CHANNELS.botModeRead,
  REMOTE_IPC_CHANNELS.botSignInsRead,
  REMOTE_IPC_CHANNELS.botSignInsAnswer,
  IPC_CHANNELS.botDecisionsList,
  IPC_CHANNELS.botDecisionsAnswer,
  IPC_CHANNELS.botDecisionsReadArtifact,
]);

const CORE_ROUTED_CHANNELS: ReadonlyMap<
  string,
  keyof typeof REMOTE_BROWSER_CORE_OPERATIONS
> = new Map([
  [IPC_CHANNELS.fileTreeDirectory, 'worker.filesystem.directory.list'],
]);

export function channelRoutedToCore(
  channel: string,
  coreCallOperations: ReadonlySet<string>,
): boolean {
  const operation = CORE_ROUTED_CHANNELS.get(channel);
  return operation !== undefined && coreCallOperations.has(operation);
}

const RESTRICTED_CHANNELS: Readonly<
  Record<Exclude<DeviceKind, 'desktop'>, ReadonlySet<string>>
> = {
  mobile: new Set<string>(MOBILE_CONTROLLER_CHANNELS),
  browser: new Set<string>(BROWSER_CONTROLLER_CHANNELS),
  hosted: new Set<string>(HOSTED_CONTROLLER_CHANNELS),
};

export function controllerMayUseChannel(
  kind: DeviceKind,
  channel: string,
  disposition: (channel: string) => RemoteChannelDisposition,
): boolean {
  if (disposition(channel) !== 'tunnel') return false;
  if (kind === 'desktop') return !NON_DESKTOP_CHANNELS.has(channel);
  return RESTRICTED_CHANNELS[kind].has(channel);
}

export function controllerMayInvoke(
  kind: DeviceKind,
  channel: string,
  args: readonly unknown[],
  disposition: (channel: string) => RemoteChannelDisposition,
  hostedProfile: HostedInvocationProfile = {},
): boolean {
  return (
    controllerInvokeDecision(
      kind,
      channel,
      args,
      disposition,
      hostedProfile,
    ) === 'allow'
  );
}

const ARGUMENT_CHECKED_INVOKES: ReadonlySet<string> = new Set([
  ...REMOTE_MEMBER_CHANNELS.harnessSetup.invoke,
  REMOTE_IPC_CHANNELS.installedItemsListStatus,
  REMOTE_IPC_CHANNELS.automationsListArchiveImpact,
  REMOTE_IPC_CHANNELS.activityReadChatWorkflowRun,
  REMOTE_IPC_CHANNELS.activityReadChatWorkflowAgentTranscript,
  REMOTE_IPC_CHANNELS.organizationSuggestedBotsList,
  REMOTE_IPC_CHANNELS.botsTriggersRead,
  REMOTE_IPC_CHANNELS.botsSchedulesRead,
  REMOTE_IPC_CHANNELS.botWorkRead,
  REMOTE_IPC_CHANNELS.botModeRead,
  REMOTE_IPC_CHANNELS.botSignInsRead,
  REMOTE_IPC_CHANNELS.botSignInsAnswer,
  REMOTE_IPC_CHANNELS.slackInterestListTerms,
  REMOTE_IPC_CHANNELS.slackInterestRemoveTerm,
  REMOTE_IPC_CHANNELS.chatCommand,
]);

export function controllerInvokeDecision(
  kind: DeviceKind,
  channel: string,
  args: readonly unknown[],
  disposition: (channel: string) => RemoteChannelDisposition,
  hostedProfile: HostedInvocationProfile = {},
): 'allow' | 'channel' | 'arguments' {
  if (!controllerMayUseChannel(kind, channel, disposition)) return 'channel';
  if (setsArtifactRepublish(channel, args)) return 'arguments';
  if (
    (kind === 'browser' || kind === 'mobile') &&
    channel === 'file:read-content'
  )
    return scopedFileReadAllowed(args) ? 'allow' : 'channel';
  if (kind === 'mobile' && channel === REMOTE_CONTROL_FILE_READ_RANGE_CHANNEL)
    return fileReadRangeArgsAllowed(args) ? 'allow' : 'channel';
  if (kind === 'mobile' && channel === REMOTE_IPC_CHANNELS.chatReadVisual)
    return mobileVisualReadAllowed(args) ? 'allow' : 'arguments';
  if (kind === 'mobile' && channel === IPC_CHANNELS.chatReadToolOutput)
    return mobileToolOutputReadAllowed(args) ? 'allow' : 'arguments';
  if (kind === 'mobile' && channel === IPC_CHANNELS.chatReadImageBlock)
    return mobileImageBlockReadAllowed(args) ? 'allow' : 'arguments';
  if (isBotDecisionChannel(channel))
    return kind === 'mobile' && mobileBotDecisionArgsAllowed(channel, args)
      ? 'allow'
      : 'arguments';
  if (
    channel === CLAUDE_MOD_SURFACE_COMMAND_CHANNEL &&
    !controllerMaySendSurfaceCommand(nestedKind(args, 'command'))
  )
    return 'channel';
  if (kind === 'browser') {
    if (browserInvocationAllowed(channel, args)) return 'allow';
    return ARGUMENT_CHECKED_INVOKES.has(channel) ? 'arguments' : 'channel';
  }
  return kind !== 'hosted' ||
    hostedInvocationAllowed(channel, args, hostedProfile)
    ? 'allow'
    : 'channel';
}

function setsArtifactRepublish(
  channel: string,
  args: readonly unknown[],
): boolean {
  if (channel !== 'automations:create' && channel !== 'automations:update')
    return false;
  const [request] = args;
  return (
    typeof request === 'object' &&
    request !== null &&
    'artifactRepublish' in request &&
    request.artifactRepublish !== undefined
  );
}

const CLAUDE_MOD_SURFACE_COMMAND_CHANNEL = 'claude-mods:surface-command';
const CLAUDE_MOD_SURFACE_PUSH_CHANNEL = 'claude-mods:surface-push';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nestedKind(args: readonly unknown[], field: string): string | null {
  const first = args[0];
  if (!isRecord(first)) return null;
  const inner = first[field];
  if (!isRecord(inner)) return null;
  return typeof inner.kind === 'string' ? inner.kind : null;
}

const CONTROLLER_SURFACE_COMMANDS: Readonly<
  Record<ClaudeModSurfaceCommand['kind'], boolean>
> = {
  press: true,
  input: true,
  select: true,
  'pane-show': true,
  'pane-focus': true,
  'pane-close': true,
  'pane-resize': true,
  scroll: true,
  focus: true,
  resend: true,
  'composer-answer': false,
  'composer-use': false,
};

const CONTROLLER_SURFACE_PUSHES: Readonly<
  Record<ClaudeModSurfaceUpdate['kind'], boolean>
> = {
  toast: true,
  status: true,
  log: true,
  panes: true,
  tree: true,
  scroll: true,
  focus: true,
  ended: true,
  'composer-activity': true,
  'composer-request': false,
  'composer-withdraw': false,
};

function kindAllowed(
  record: Readonly<Record<string, boolean>>,
  kind: string | null,
): boolean {
  return kind !== null && record[kind] === true;
}

function controllerMaySendSurfaceCommand(kind: string | null): boolean {
  return kindAllowed(CONTROLLER_SURFACE_COMMANDS, kind);
}

export function controllerPushWithheld(
  channel: string,
  args: readonly unknown[],
): boolean {
  if (channel !== CLAUDE_MOD_SURFACE_PUSH_CHANNEL) return false;
  return !kindAllowed(CONTROLLER_SURFACE_PUSHES, nestedKind(args, 'push'));
}

export function controllerKindPushWithheld(
  kind: DeviceKind,
  channel: string,
  args: readonly unknown[],
  interest: ChatInterestDeclaration | undefined,
): boolean {
  if (kind !== 'mobile' || channel !== IPC_CHANNELS.chatEvent) return false;
  const event = args[0];
  if (
    typeof event !== 'object' ||
    event === null ||
    !('data' in event) ||
    !isPromptSuggestionEventData(event.data)
  )
    return true;
  return !interest?.focused.some(
    (chat) =>
      'projectId' in event &&
      'worktreeId' in event &&
      'chatId' in event &&
      chat.projectId === event.projectId &&
      chat.worktreeId === event.worktreeId &&
      chat.chatId === event.chatId,
  );
}

export function controllerKindPushArgs(
  kind: DeviceKind,
  channel: string,
  args: unknown[],
): unknown[] {
  if (kind !== 'mobile' || channel !== IPC_CHANNELS.preferencesSynced)
    return args;
  const preferences = args[0];
  const off =
    typeof preferences === 'object' &&
    preferences !== null &&
    'promptSuggestionsEnabled' in preferences &&
    preferences.promptSuggestionsEnabled === false;
  return [{ promptSuggestionsEnabled: !off }];
}

export const FIRST_PARTY_CLIENT_NAMES: Readonly<
  Record<HostedFirstPartyClient, string>
> = {
  slack: 'Slack',
  telegram: 'Telegram',
  discord: 'Discord',
  webhook: 'Webhook',
  'webhook-workflow': 'Workflow webhook',
  linear: 'Linear',
  'bot-triggers': 'Bot triggers',
};

const HOSTED_AGENT_SENDER_LABEL = 'canopy-hosted-agent-sender-v1';

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_AGENT_NAME_LENGTH = 120;

export function accountUserIdFrom(
  signedInAccount: string | null,
): string | null {
  if (signedInAccount === null || !signedInAccount.startsWith('account:'))
    return null;
  const id = signedInAccount.slice('account:'.length).trim().toLowerCase();
  return UUID_PATTERN.test(id) ? id : null;
}

export function hostedAgentSender(input: {
  readonly rootDeviceId: string;
  readonly rootName: string;
  readonly accountUserId: string | null;
  readonly firstPartyClient?: HostedFirstPartyClient;
}): ExternalAgentSender | null {
  if (input.accountUserId === null) return null;
  const hash = createHash('sha256')
    .update(HOSTED_AGENT_SENDER_LABEL, 'utf8')
    .update(Buffer.from([0]))
    .update(input.rootDeviceId, 'utf8');
  if (input.firstPartyClient !== undefined)
    hash.update(Buffer.from([0])).update(input.firstPartyClient, 'utf8');
  const digest = hash.digest('hex');
  const variant = ((parseInt(digest.slice(16, 17), 16) & 0x3) | 0x8).toString(
    16,
  );
  const connectionId = [
    digest.slice(0, 8),
    digest.slice(8, 12),
    `8${digest.slice(13, 16)}`,
    `${variant}${digest.slice(17, 20)}`,
    digest.slice(20, 32),
  ].join('-');
  if (input.firstPartyClient !== undefined) {
    return parseExternalAgentSender({
      kind: 'external_agent',
      connectionId,
      clientName: FIRST_PARTY_CLIENT_NAMES[input.firstPartyClient],
      verified: true,
      userId: input.accountUserId,
    });
  }
  const name = input.rootName
    .replace(/\p{Cc}/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  let clientName = '';
  for (const character of name) {
    if (clientName.length + character.length > MAX_AGENT_NAME_LENGTH) break;
    clientName += character;
  }
  return parseExternalAgentSender({
    kind: 'external_agent',
    connectionId,
    clientName: clientName.trim() || 'Agents',
    verified: false,
    userId: input.accountUserId,
  });
}

export function kindMayPairByProof(kind: DeviceKind): boolean {
  return kind === 'desktop' || kind === 'mobile' || kind === 'browser';
}

export function authenticatedPresenceKind(
  peer: DeviceRelayDeviceInfo | undefined,
  relayFeatures: ReadonlyArray<string>,
): DeviceKind | null {
  if (!peer) return null;
  if (!relayFeatures.includes(DEVICE_RELAY_FEATURE_DEVICE_KIND)) return null;
  return deviceKindOrDefault(peer);
}

export type PairedKindDecision =
  | { outcome: 'grant'; kind: DeviceKind; authenticated: boolean }
  | { outcome: 'narrow'; kind: Exclude<DeviceKind, 'desktop'> }
  | { outcome: 'deny' };

export function decidePairedKind(
  pinned: DeviceKind,
  presence: DeviceKind | null,
): PairedKindDecision {
  if (presence === null) {
    return pinned === 'desktop'
      ? { outcome: 'grant', kind: 'desktop', authenticated: false }
      : { outcome: 'deny' };
  }
  if (presence === pinned) {
    return { outcome: 'grant', kind: pinned, authenticated: true };
  }
  if (pinned === 'desktop' && presence !== 'desktop') {
    return { outcome: 'narrow', kind: presence };
  }
  return { outcome: 'deny' };
}

export function verifyHostedDelegation(
  delegation: HostedDelegation,
  initiatorKey: string,
  now: number,
): boolean {
  if (delegation.sessionPublicKey !== initiatorKey) return false;
  if (
    !(now < delegation.expiresAt) ||
    delegation.expiresAt > now + HOSTED_DELEGATION_MAX_MS
  ) {
    return false;
  }
  const signature = decodeCanonicalBase64url(delegation.signature, 64);
  if (signature === null) return false;
  try {
    return verify(
      null,
      hostedDelegationSigningBytes(
        delegation.sessionPublicKey,
        delegation.expiresAt,
        delegation.firstPartyClient,
      ),
      importEd25519PublicKey(delegation.rootPublicKey),
      signature,
    );
  } catch {
    return false;
  }
}

export {
  pairingProofFor,
  pairingProofMatches,
} from '@canopy/core-runtime/node/remote-control-host/pairing-proof';

function requiredFeatures(
  kind: DeviceKind,
): ReadonlyArray<keyof NonNullable<HelloResult['features']>> {
  switch (kind) {
    case 'desktop':
      return [];
    case 'mobile':
    case 'browser':
      return ['controllerProfiles', 'pairingProof'];
    case 'hosted':
      return ['controllerProfiles', 'hostedDelegation'];
  }
}

export type HelloDecision =
  | { outcome: 'compatible'; oneWindow: boolean }
  | { outcome: 'incompatible'; oneWindow: boolean }
  | { outcome: 'refused'; reason: string };

export function negotiateHello(
  params: HelloParams,
  kind: DeviceKind,
  host: RemoteVersion,
  features: NonNullable<HelloResult['features']> = HOST_FEATURES,
): HelloDecision {
  const controller = params.controller;
  if (controller !== undefined && controller.kind !== kind) {
    return {
      outcome: 'refused',
      reason: 'The controller profile does not match this device.',
    };
  }
  if (controller?.mode !== undefined) {
    return negotiateOneWindow(
      controller.mode,
      controller.minVersion,
      kind,
      params.version,
      host,
    );
  }
  if (params.version.protocolVersion === host.protocolVersion) {
    return { outcome: 'compatible', oneWindow: false };
  }
  if (controller === undefined || kind === 'desktop') {
    return { outcome: 'incompatible', oneWindow: false };
  }
  const supported = requiredFeatures(kind).every(
    (feature) => features[feature] === true,
  );
  return supported &&
    controller.minVersion <= host.protocolVersion &&
    controller.minVersion <= params.version.protocolVersion
    ? { outcome: 'compatible', oneWindow: false }
    : { outcome: 'incompatible', oneWindow: false };
}

function negotiateOneWindow(
  mode: string,
  minVersion: number,
  kind: DeviceKind,
  controller: RemoteVersion,
  host: RemoteVersion,
): HelloDecision {
  if (kind !== 'desktop') {
    return {
      outcome: 'refused',
      reason: 'Only a desktop controller may name a mode.',
    };
  }
  const admitted =
    mode === DESKTOP_ONE_WINDOW_MODE &&
    minVersion <= host.protocolVersion &&
    minVersion <= controller.protocolVersion &&
    controller.protocolVersion >= DESKTOP_ONE_WINDOW_MIN_PROTOCOL_VERSION &&
    host.protocolVersion >= DESKTOP_ONE_WINDOW_MIN_PROTOCOL_VERSION;
  return { outcome: admitted ? 'compatible' : 'incompatible', oneWindow: true };
}

export function oneWindowMayUseChannel(
  channel: string,
  disposition: (channel: string) => RemoteChannelDisposition,
): boolean {
  return disposition(channel) === 'tunnel' && oneWindowChannelAllowed(channel);
}

export function oneWindowMayInvoke(
  channel: string,
  args: readonly unknown[],
  disposition: (channel: string) => RemoteChannelDisposition,
): boolean {
  return (
    oneWindowMayUseChannel(channel, disposition) &&
    oneWindowInvocationAllowed(channel, args)
  );
}

export function oneWindowMaySend(
  channel: string,
  args: readonly unknown[],
  disposition: (channel: string) => RemoteChannelDisposition,
): boolean {
  return (
    oneWindowMayUseChannel(channel, disposition) &&
    oneWindowSendAllowed(channel, args)
  );
}
