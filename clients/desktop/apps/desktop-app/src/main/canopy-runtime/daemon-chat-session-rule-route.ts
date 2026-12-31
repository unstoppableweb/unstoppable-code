import { runAgentHostWrite } from '@canopy/core-client';
import { CanopyOutcomeUnknownError } from '@canopy/core-client/outcome';
import { toPortableApprovalRule } from '@canopy/core-runtime/node/agent/approvals';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { sendDenyRulesBeyond } from '@canopy/desktop-shared/lib/send-approval-narrowing';
import type {
  ApprovalRule,
  ChatSendMessageRequest,
} from '@canopy/desktop-shared/types';
import { CORE_CHAT_INGEST_GRANT } from '@canopy/protocol/canopy-core';
import { PIPELINE_EDITOR_PROJECT_ID } from '@canopy/protocol/chat-targets';
import { markChatApprovalStateChanged } from '../approvals/rule-revisions';
import { coreDaemonAppliesChatRules } from '../lib/chat-rule-agents';
import { chatUnreadWhileBusy } from '../lib/chat-send-refusals';
import { canonicalDaemonChatScope } from '../lib/cowork-migration-map';
import { logMainProcessWarn } from '../lib/main-process-logging';
import {
  DAEMON_CHAT_INGEST_PLATFORMS,
  type ChatTurnPauseRouteOptions,
} from './daemon-chat-ingest-route';
import { takesMainHostedOffers } from './daemon-chat-main-hosted-offer-wire';
import {
  openDaemonChatSession,
  resolveDaemonChatRoute,
  typedChatDaemonError,
} from './daemon-chat-session';

const OPERATION = 'core.chat.sessionRule.add';

interface SessionRuleChat {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

async function sendRule(
  { projectId, worktreeId, chatId }: SessionRuleChat,
  rule: ApprovalRule,
  options: ChatTurnPauseRouteOptions,
): Promise<void> {
  const scope = canonicalDaemonChatScope({ projectId, worktreeId });
  await runAgentHostWrite({
    operation: OPERATION,
    daemon: async (attempt) => {
      const client = await (
        options.session ??
        ((): ReturnType<typeof openDaemonChatSession> =>
          openDaemonChatSession('electron-main:chat-ingest', [
            CORE_CHAT_INGEST_GRANT,
          ]))
      )();
      attempt.markReached();
      attempt.markDispatched();
      try {
        return await client.instruction(OPERATION, {
          scope,
          chatId,
          rule: { ...toPortableApprovalRule(rule), origin: 'prompt' },
          _meta: { idempotencyKey: `session-rule:${chatId}:${rule.id}` },
        });
      } catch (error) {
        if (client.signal?.aborted) throw new CanopyOutcomeUnknownError();
        throw error;
      }
    },
  });
}

async function saveInDaemon(
  chat: SessionRuleChat,
  rule: ApprovalRule,
  options: ChatTurnPauseRouteOptions,
): Promise<void> {
  let maybeStored = false;
  try {
    try {
      await sendRule(chat, rule, options);
    } catch (error) {
      if (!(error instanceof CanopyOutcomeUnknownError)) throw error;
      maybeStored = true;
      await sendRule(chat, rule, options);
    }
    maybeStored = true;
    noteSaved(chat, rule);
  } finally {
    if (maybeStored)
      markChatApprovalStateChanged({
        projectId: chat.projectId,
        worktreeId: chat.worktreeId,
        chatId: chat.chatId,
      });
  }
}

const savedRules = new Map<string, readonly ApprovalRule[]>();
const MAX_SAVED_CHATS = 1_024;

const chatKey = (chat: SessionRuleChat): string =>
  JSON.stringify([chat.projectId, chat.worktreeId, chat.chatId]);

function noteSaved(chat: SessionRuleChat, rule: ApprovalRule): void {
  const key = chatKey(chat);
  const rules = [...(savedRules.get(key) ?? []), rule];
  savedRules.delete(key);
  savedRules.set(key, rules);
  if (savedRules.size <= MAX_SAVED_CHATS) return;
  const oldest = savedRules.keys().next();
  if (!oldest.done) savedRules.delete(oldest.value);
}

async function readStored(
  chat: SessionRuleChat,
  options?: { readonly askOnce: true },
): Promise<
  | {
      readonly rules: readonly ApprovalRule[];
      readonly provider: string | undefined;
    }
  | 'busy'
  | undefined
> {
  const { readHostedTurnSettings } =
    await import('./daemon-chat-hosted-turn-settings');
  const read = await readHostedTurnSettings(
    {
      projectId: chat.projectId,
      worktreeId: chat.worktreeId,
      chatId: chat.chatId,
    },
    options,
  );
  if (read.status === 'missing') return { rules: [], provider: undefined };
  if (read.status === 'unread' && read.busy) return 'busy';
  if (
    read.status !== 'read' ||
    !read.answered.includes('sessionApprovalRules') ||
    read.unreadable.includes('sessionApprovalRules')
  )
    return undefined;
  return {
    rules: read.stored.sessionApprovalRules ?? [],
    provider: read.stored.providerType,
  };
}

export const readStoredSessionRules = async (
  chat: SessionRuleChat,
): Promise<readonly ApprovalRule[] | undefined> => {
  const stored = await readStored(chat, { askOnce: true });
  return stored === 'busy' ? undefined : stored?.rules;
};

function rulesRefusal(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message,
    details: {
      reason: 'host_state_unwired',
      operation: 'core.chat.message.send',
    },
    retry: { kind: 'never' },
  });
}

const notApplied = (): CanopyOperationError =>
  rulesRefusal(
    "Couldn't send the message. This chat has saved approval rules, and this agent can't apply them here yet.",
  );

function turnAppliesRules(
  request: Omit<ChatSendMessageRequest, 'providerType'> & {
    readonly providerType?: string;
  },
  provider: string | undefined,
  rules: readonly ApprovalRule[] | 'unread',
  followUp: boolean,
): boolean {
  return (
    coreDaemonAppliesChatRules(provider, rules, request) ||
    (request.projectId === PIPELINE_EDITOR_PROJECT_ID &&
      (provider === 'codex' || provider === 'ollama')) ||
    (followUp &&
      (request.sendWhileRunning === 'steer' || takesMainHostedOffers))
  );
}

export function daemonAppliesSessionRules(
  request: ChatSendMessageRequest,
  followUp = false,
): boolean {
  const rules = request.sessionApprovalRules ?? [];
  if (rules.length === 0) return true;
  const named = request.executionHarness ?? request.providerType;
  return (
    rules.every(
      ({ behavior }) => behavior === 'allow' || behavior === 'deny',
    ) &&
    (named === undefined || turnAppliesRules(request, named, rules, followUp))
  );
}

export function refuseUnappliedSessionRules(
  request: ChatSendMessageRequest,
  followUp = false,
): void {
  if (!daemonAppliesSessionRules(request, followUp)) throw notApplied();
}

export async function assertDaemonAppliesSessionRules(
  request: ChatSendMessageRequest,
  followUp = false,
): Promise<void> {
  refuseUnappliedSessionRules(request, followUp);
  const carried = request.sessionApprovalRules ?? [];
  const named = request.executionHarness ?? request.providerType;
  const known =
    sendDenyRulesBeyond(savedRules.get(chatKey(request)) ?? [], carried)
      .length === 0;
  if (known && turnAppliesRules(request, named, 'unread', followUp)) return;
  const stored = await readStored(request);
  if (stored === undefined || stored === 'busy') {
    if (carried.length === 0) return;
    if (stored === 'busy') throw chatUnreadWhileBusy();
    throw rulesRefusal(
      "Couldn't send the message because this chat's approval rules couldn't be checked. Try again.",
    );
  }
  if (
    (stored.rules.length > 0 || carried.length > 0) &&
    !turnAppliesRules(
      { ...request, providerType: request.providerType ?? stored.provider },
      named ?? stored.provider,
      [...stored.rules, ...carried],
      followUp,
    )
  )
    throw notApplied();
  if (sendDenyRulesBeyond(stored.rules, carried).length > 0)
    throw rulesRefusal(
      "Couldn't send the message because a rule that blocks a tool in this chat isn't saved. Reload the window, which removes the rule. To keep blocking the tool, add a Deny rule for the project or everywhere in Settings → Permissions. In Full access, the agent may still use the tool.",
    );
}

function failureOf(error: unknown): string {
  const typed = typedChatDaemonError(error);
  if (typed instanceof CanopyOperationError)
    return typed.payload.code ?? typed.payload.kind;
  return typed instanceof Error ? typed.name : 'unknown';
}

export async function saveChatSessionRule(
  chat: SessionRuleChat,
  rule: ApprovalRule,
  inProcess: () => Promise<boolean>,
  options: ChatTurnPauseRouteOptions = {},
): Promise<boolean> {
  let failure = 'not_updated';
  try {
    if (
      resolveDaemonChatRoute(DAEMON_CHAT_INGEST_PLATFORMS, options)() ===
      'daemon'
    ) {
      await saveInDaemon(chat, rule, options);
      return true;
    }
    if (await inProcess()) return true;
  } catch (error) {
    failure = failureOf(error);
  }
  logMainProcessWarn(
    `[approvals] Could not save the ${rule.behavior} rule for chat ${chat.projectId}/${chat.worktreeId}/${chat.chatId} (${failure}); the tool call is denied`,
  );
  return false;
}
