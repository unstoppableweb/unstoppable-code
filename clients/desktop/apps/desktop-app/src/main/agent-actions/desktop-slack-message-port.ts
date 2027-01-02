import {
  AgentPortError,
  type AgentActionCall,
  type AgentSlackMessagePort,
  type AgentSlackMessageRequest,
} from '@canopy/agent-actions';
import type { SlackMessageAgent } from '@canopy/protocol/canopy-core';
import {
  APP_ADVISOR_BOT_ID,
  botIdForProjectId,
  isBotProjectId,
} from '@canopy/protocol/chat-targets';
import type { BotGlyph } from '@canopy/protocol/bot-glyph';
import { isBotModesEnabled } from '../bots/bot-modes-rollout';
import type { CanopyInjectedToolRuntime } from '../canopy-tools/core';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { createCallingTurnStopper } from './desktop-calling-turn-stop';
import {
  SLACK_MESSAGE_APPROVAL_CHECK,
  slackMessageApproval,
} from './slack-message-approval';

type Call = AgentActionCall<CanopyInjectedToolRuntime>;
type Scope = NonNullable<Call['scope']>;

const BOT_IMAGE_WAIT_MS = 3_000;

const NOT_APPROVED =
  'The Slack message was not approved, so nothing was posted.';
const NO_CHAT =
  'Slack messages need a live calling chat, so nothing was posted.';
const BOT_UNREADABLE =
  "This Bot's name couldn't be read, so nothing was posted. Try again shortly.";

async function isApproved(
  request: AgentSlackMessageRequest,
  call: Call,
  scope: Scope,
  stopTurn: () => Promise<void>,
): Promise<boolean> {
  if (isBotProjectId(scope.workspaceId)) {
    if (isBotModesEnabled()) return true;
    return (
      (await call.host.authorizeSlackMessage?.(request, {
        toolUseId: call.toolUseId,
        signal: call.signal,
        stopTurn,
      })) === true
    );
  }
  const { requestChatApproval } =
    await import('../approvals/approval-session-registry');
  const outcome = await requestChatApproval(
    scope.workspaceId,
    scope.worktreeId,
    scope.chatId,
    SLACK_MESSAGE_APPROVAL_CHECK,
    {
      ...slackMessageApproval(request, call.toolUseId),
      ...(call.signal ? { signal: call.signal } : {}),
    },
  );
  if (outcome.decision === 'allow') return true;
  if (outcome.stopTurn) await stopTurn();
  return false;
}

async function botImageUrl(
  glyph: BotGlyph | undefined,
): Promise<string | null> {
  if (glyph?.kind !== 'image') return null;
  const { botAvatarCloud } = await import('../bots/bot-avatar-cloud');
  const cloud = botAvatarCloud();
  let changed = (): void => undefined;
  const uploaded = new Promise<void>((resolve) => {
    changed = resolve;
  });
  const unsubscribe = cloud.onChange(() => changed());
  const timer = setTimeout(() => changed(), BOT_IMAGE_WAIT_MS);
  try {
    const known = await cloud.imageUrlFor(glyph);
    if (known !== null) return known;
    await uploaded;
    return await cloud.imageUrlFor(glyph);
  } finally {
    clearTimeout(timer);
    unsubscribe();
  }
}

async function readBot(
  botId: string,
): Promise<{ name: string; glyph?: BotGlyph } | undefined> {
  const { getBotRegistryStore } = await import('../bots/store-runtime');
  const store = getBotRegistryStore();
  await store.loadForRead();
  return store.snapshot().find((entry) => entry.botId === botId);
}

async function agentOf(scope: Scope): Promise<SlackMessageAgent> {
  const botId = botIdForProjectId(scope.workspaceId);
  if (botId === null || botId === APP_ADVISOR_BOT_ID) return { kind: 'agent' };
  const bot = await readBot(botId).catch((error: unknown) => {
    logMainProcessWarn('[slack] The sending Bot could not be read', error);
    return undefined;
  });
  const name = bot?.name.trim() ?? '';
  if (bot === undefined || name === '')
    throw new AgentPortError('surface_unavailable', BOT_UNREADABLE, true);
  const imageUrl = await botImageUrl(bot.glyph).catch((error: unknown) => {
    logMainProcessWarn('[slack] The sending Bot has no picture URL', error);
    return null;
  });
  return {
    kind: 'bot',
    botId,
    name,
    ...(imageUrl === null ? {} : { imageUrl }),
  };
}

export function createDesktopSlackMessagePort(): AgentSlackMessagePort<CanopyInjectedToolRuntime> {
  const stopCallingTurn = createCallingTurnStopper(
    'Slack message: Deny and stop could not stop the turn.',
  );
  return {
    send: async (request, idempotencyKey, call) => {
      const { scope } = call;
      if (!scope || call.signal?.aborted)
        throw new AgentPortError('surface_unavailable', NO_CHAT);
      const { readPersonCredential } =
        await import('../canopy-cloud/person-credential');
      if ((await readPersonCredential()) === null)
        return { status: 'refused', reason: 'signedOut' };
      const approved = await isApproved(request, call, scope, () =>
        stopCallingTurn(call),
      );
      if (!approved || call.signal?.aborted)
        throw new AgentPortError('authorization_conflict', NOT_APPROVED);
      const agent = await agentOf(scope);
      const credential = await readPersonCredential();
      if (credential === null)
        return { status: 'refused', reason: 'signedOut' };
      if (call.signal?.aborted)
        throw new AgentPortError('surface_unavailable', NO_CHAT);
      const { sendSlackMessage } =
        await import('../canopy-cloud/slack-message-client');
      return sendSlackMessage(
        {
          ...request,
          agent,
          source: {
            projectId: scope.workspaceId,
            worktreeId: scope.worktreeId,
            chatId: scope.chatId,
          },
          _meta: { idempotencyKey },
        },
        credential.context,
        call.signal,
      );
    },
  };
}

export const desktopSlackMessagePort = createDesktopSlackMessagePort();
