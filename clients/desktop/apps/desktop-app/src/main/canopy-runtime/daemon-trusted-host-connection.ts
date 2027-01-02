import { isDeepStrictEqual } from 'node:util';
import { isRecord } from '@canopy/core-runtime/node/type-guards';
import { stableStringify } from '@canopy/desktop-shared/lib/stable-hash';
import {
  CORE_CHAT_HOST_SEND_HOOK_FEATURES,
  CoreChatMessageSendParamsSchema,
  CoreChatTurnLaunchParamsSchema,
  CoreChatTurnLaunchReceiptSchema,
  CORE_CHAT_TURN_LAUNCH_PROBE_ROOT_PREFIX,
  type CanopyCallerDescriptor,
  type CanopyInstructionParams,
} from '@canopy/protocol/canopy-core';
import { agentSendOnWire } from './agent-send-wire';
import {
  agentSendFromCaller,
  hostSendFromCaller,
} from './core-chat-message-command-adapter';
import { HOOK_CHAT_FEATURE } from './daemon-chat-seed-trust';
import { openDaemonChatSession } from './daemon-chat-session';
import {
  builtHostSend,
  composedChatSendCommandId,
  trustedHostSendFeature,
  verifiedAgentIntent,
  verifiedAgentSend,
} from './daemon-host-send-trust';
import type { ElectronDaemonClient } from './electron-daemon-host';
import { isMainFeatureChatCaller } from './daemon-routable-caller';

type SendParams = CanopyInstructionParams<'core.chat.message.send'>;
type LaunchParams = CanopyInstructionParams<'core.chat.turn.launch'>;

const SEND = 'core.chat.message.send';
const LAUNCH = 'core.chat.turn.launch';
const MAX_SAVED = 512;

export type TrustedMainSendConnection = Pick<
  ElectronDaemonClient,
  'instruction' | 'manifest' | 'runtime'
>;

const plain = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

const HOOK_FEATURES: ReadonlySet<string> = new Set(
  CORE_CHAT_HOST_SEND_HOOK_FEATURES,
);

const HOOK_SEND_FIELDS: ReadonlySet<string> = new Set([
  'scope',
  'commandId',
  '_meta',
  'chatId',
  'messageId',
  'text',
  'hostSend',
  'launchIntent',
]);

const HOOK_FACTS: ReadonlySet<string> = new Set([
  'feature',
  'initiationSource',
  'botModeOrigins',
]);

const HOOK_TERMINAL_FIELDS: ReadonlySet<string> = new Set([
  'scope',
  'commandId',
  '_meta',
  'chatId',
  'messageId',
  'text',
  'origin',
  'initiationSource',
  'hostAttachments',
]);

const setsOnly = (value: object, allowed: ReadonlySet<string>): boolean =>
  Object.entries(value).every(
    ([field, entry]) => entry === undefined || allowed.has(field),
  );

const namesNoBot = ({
  botModeOrigins,
}: NonNullable<SendParams['hostSend']>): boolean =>
  botModeOrigins === undefined || botModeOrigins.length === 0;

const admittedHostSends = new WeakMap<object, string | undefined>();
const savedMessages = new Map<string, unknown>();

const CHECKED_AGENT_FIELDS: ReadonlySet<string> = new Set([
  'scope',
  'commandId',
  '_meta',
  'chatId',
  'messageId',
  'text',
  'agentSend',
  'mayQueueAgentSend',
  'launchIntent',
] as const satisfies readonly (keyof SendParams)[]);

const savedKey = (
  message: Pick<LaunchParams, 'scope' | 'chatId' | 'messageId' | 'receipt'>,
): string =>
  JSON.stringify([
    message.scope.workspaceId,
    message.scope.worktreeId,
    message.chatId,
    message.messageId,
    message.receipt.attemptRef,
    message.receipt.admissionGeneration,
  ]);

export function admitTrustedHostSend(
  params: SendParams,
  caller: CanopyCallerDescriptor | undefined,
): void {
  const { hostSend } = params;
  const feature = hostSend?.feature ?? hookTerminalFeature(params);
  const built = builtHostSend();
  if (
    feature === undefined ||
    trustedHostSendFeature() !== feature ||
    composedChatSendCommandId() !== params.commandId ||
    !isMainFeatureChatCaller(caller, feature) ||
    (HOOK_FEATURES.has(feature) && built === undefined)
  )
    throw hostSendFromCaller();
  admittedHostSends.set(params, built);
}

function hookTerminalFeature(params: SendParams): string | undefined {
  return params.initiationSource === 'hook' &&
    params.origin?.kind === 'terminalInitialPrompt'
    ? HOOK_CHAT_FEATURE
    : undefined;
}

function isAdmittedHostSend(input: unknown, params: SendParams): boolean {
  if (
    typeof input !== 'object' ||
    input === null ||
    !admittedHostSends.has(input)
  )
    return false;
  const built = admittedHostSends.get(input);
  if (built !== undefined && stableStringify(input) !== built) return false;
  const { hostSend } = params;
  if (hostSend === undefined) return setsOnly(params, HOOK_TERMINAL_FIELDS);
  return (
    !HOOK_FEATURES.has(hostSend.feature) ||
    (setsOnly(params, HOOK_SEND_FIELDS) &&
      setsOnly(hostSend, HOOK_FACTS) &&
      namesNoBot(hostSend))
  );
}

function isVerifiedAgentSend(params: SendParams): boolean {
  const checked = verifiedAgentSend();
  if (!checked) return false;
  const expected = agentSendOnWire(
    checked,
    true,
    params.agentSend !== undefined && 'setup' in params.agentSend,
  );
  const intent = verifiedAgentIntent();
  return (
    expected.success &&
    setsOnly(params, CHECKED_AGENT_FIELDS) &&
    intent !== undefined &&
    params.launchIntent !== undefined &&
    isDeepStrictEqual(intent, plain(params.launchIntent)) &&
    expected.data.provenance.acceptedInputId === params.messageId &&
    checked.projectId === params.scope.workspaceId &&
    checked.worktreeId === params.scope.worktreeId &&
    checked.chatId === params.chatId &&
    checked.userMessageId === params.messageId &&
    checked.text === params.text &&
    isDeepStrictEqual(plain(expected.data), plain(params.agentSend))
  );
}

function assertMainsOwnSend(input: unknown): void {
  const parsed = CoreChatMessageSendParamsSchema.safeParse(input);
  if (!parsed.success) throw hostSendFromCaller();
  const params = parsed.data;
  const refused =
    params.agentSend === undefined ? hostSendFromCaller : agentSendFromCaller;
  const admitted =
    params.agentSend === undefined
      ? isAdmittedHostSend(input, params)
      : params.hostSend === undefined && isVerifiedAgentSend(params);
  if (
    !admitted ||
    params.pairedSender !== undefined ||
    params.remoteBridge !== undefined
  )
    throw refused();
}

function noteSaved(input: unknown, sent: unknown): void {
  const params = CoreChatMessageSendParamsSchema.safeParse(input);
  const launch = CoreChatTurnLaunchReceiptSchema.safeParse(
    Reflect.get(Object(sent), 'launchReceipt'),
  );
  if (!params.success || !launch.success) return;
  const key = savedKey({ ...params.data, receipt: launch.data });
  savedMessages.delete(key);
  const oldest = savedMessages.keys().next();
  if (savedMessages.size >= MAX_SAVED && oldest.done !== true)
    savedMessages.delete(oldest.value);
  savedMessages.set(key, plain(params.data.launchIntent ?? null));
}

export function isSavedMainSend(params: LaunchParams): boolean {
  return (
    params.host === undefined &&
    params.wake === undefined &&
    params.inspect === undefined &&
    savedMessages.has(savedKey(params))
  );
}

function startsAsSaved(params: LaunchParams): boolean {
  const saved = savedMessages.get(savedKey(params));
  const probes = params.intent.cwdRootId.startsWith(
    CORE_CHAT_TURN_LAUNCH_PROBE_ROOT_PREFIX,
  );
  return isDeepStrictEqual(
    saved,
    plain({
      ...params.intent,
      ...(probes && {
        cwdRootId: isRecord(saved) ? saved.cwdRootId : undefined,
      }),
    }),
  );
}

function assertSavedMainSend(input: unknown): void {
  const params = CoreChatTurnLaunchParamsSchema.safeParse(input);
  if (
    !params.success ||
    !isSavedMainSend(params.data) ||
    !startsAsSaved(params.data)
  )
    throw hostSendFromCaller();
}

export async function connectTrustedMainSends(): Promise<TrustedMainSendConnection> {
  const client = await openDaemonChatSession('electron-main:trusted-sends', [
    'core.chat.write',
    'core.chat.agentSend',
  ]);
  const instruction: ElectronDaemonClient['instruction'] = async (
    name,
    params,
    ...options
  ) => {
    if (name === SEND) assertMainsOwnSend(params);
    else if (name === LAUNCH) assertSavedMainSend(params);
    else throw hostSendFromCaller();
    const result = await client.instruction(name, params, ...options);
    if (name === SEND) noteSaved(params, result);
    return result;
  };
  return { instruction, manifest: client.manifest, runtime: client.runtime };
}
