import { AsyncLocalStorage } from 'node:async_hooks';
import { isRecord } from '@canopy/core-runtime/node/type-guards';
import { stableStringify } from '@canopy/desktop-shared/lib/stable-hash';
import type { ChatSendMessageRequest } from '@canopy/desktop-shared/types';
import type { CanopyInstructionParams } from '@canopy/protocol/canopy-core';

type BuiltSend = CanopyInstructionParams<'core.chat.message.send'>;

const trustedSend = new AsyncLocalStorage<{
  readonly feature: string;
  readonly built?: string;
}>();

export function runAsTrustedHostSend<Result>(
  feature: string,
  send: () => Promise<Result>,
  built?: BuiltSend,
): Promise<Result> {
  return trustedSend.run(
    { feature, ...(built && { built: stableStringify(built) }) },
    send,
  );
}

export function builtHostSend(): string | undefined {
  return trustedSend.getStore()?.built;
}

const composedSend = new AsyncLocalStorage<{
  commandId: string;
  sessionFailed?: (connectTimeout: boolean) => void;
}>();

export function runAsComposedChatSend<Result>(
  commandId: string,
  send: () => Promise<Result>,
  sessionFailed?: (connectTimeout: boolean) => void,
): Promise<Result> {
  return composedSend.run({ commandId, sessionFailed }, send);
}

export function composedChatSendCommandId(): string | undefined {
  return composedSend.getStore()?.commandId;
}

export function noteComposedSendSessionFailure(
  commandId: string,
  connectTimeout: boolean,
): void {
  const send = composedSend.getStore();
  if (send?.commandId === commandId) send.sessionFailed?.(connectTimeout);
}

export function trustedHostSendFeature(): string | undefined {
  return trustedSend.getStore()?.feature;
}

const trustedAttachments = new AsyncLocalStorage<true>();

export function runAsTrustedAttachmentSend<Result>(
  send: () => Promise<Result>,
): Promise<Result> {
  return trustedAttachments.run(true, send);
}

export function isTrustedAttachmentSend(): boolean {
  return trustedAttachments.getStore() === true;
}

const VERIFIED_FIELDS = [
  'projectId',
  'worktreeId',
  'chatId',
  'userMessageId',
  'text',
  'agentSent',
  'agentSenderProvenance',
  'hiddenContext',
  'automationDispatch',
  'turnOverride',
  'agentSendSetup',
] as const satisfies readonly (keyof ChatSendMessageRequest)[];

type VerifiedAgentSend = Partial<
  Record<(typeof VERIFIED_FIELDS)[number], unknown>
>;

interface VerifiedAgent {
  send?: string;
  intent?: string;
}

const verifiedAgent = new AsyncLocalStorage<VerifiedAgent>();

export async function runAsVerifiedAgentSend<Result>(
  request: ChatSendMessageRequest,
  send: () => Result | Promise<Result>,
): Promise<Result> {
  const checked: VerifiedAgent = {
    send: JSON.stringify(
      Object.fromEntries(
        VERIFIED_FIELDS.map((field) => [field, request[field]]),
      ),
    ),
  };
  try {
    return await verifiedAgent.run(checked, send);
  } finally {
    delete checked.send;
  }
}

export function bindVerifiedAgentIntent(
  userMessageId: string,
  intent: unknown,
): void {
  const checked = verifiedAgent.getStore();
  if (verifiedAgentSend()?.userMessageId === userMessageId && checked)
    checked.intent ??= JSON.stringify(intent);
}

export function verifiedAgentIntent(): unknown {
  const intent = verifiedAgent.getStore()?.intent;
  return intent === undefined ? undefined : JSON.parse(intent);
}

export function verifiedAgentSend(): VerifiedAgentSend | undefined {
  const send = verifiedAgent.getStore()?.send;
  if (send === undefined) return undefined;
  const checked: unknown = JSON.parse(send);
  return isRecord(checked) ? checked : undefined;
}
