'use client';

import {
  AGENT_SENT_INLINE_TITLE_CLASS,
  AGENT_SENT_TITLE_CLASS,
  CHAT_META_TEXT_CLASS,
} from '../../primitives/control-button-shared';
import { Badge } from '../../primitives/Badge';
import { ControlButton } from '../../primitives/Button';
import { Tooltip } from '../../primitives/Tooltip';
import { memo, type JSX } from 'react';
import type { ChatAgentSentInfo } from '@canopy/protocol/remote-control/shell';
import type { AgentSentInfo } from '@canopy/protocol/remote-control/shell/external-agent-sender';
import type { BotColor } from '@canopy/protocol/bot-glyph';
import {
  APP_ADVISOR_BOT_ID,
  BOT_PRIMARY_SCOPE_ID,
} from '@canopy/protocol/chat-targets';
import { parseAuthorityQualifiedId } from '@canopy/protocol/authority-qualified-id';
import { AgentIcon, WorkflowIcon } from '../../icons/AppIcons';
import { BotGlyph } from '../bots/BotGlyph';
import {
  botTintColor,
  useBotColors,
  useBotIdentity,
  type BotIdentity,
} from '../bots/BotIdentityDirectory';
import { REPLAY_MASK_CLASS } from '../../lib/replay-privacy';
import { AgentSentMarker } from './AgentSentMarker';
import { useAgentSentSenderOpener } from './AgentSentSenderOpener';
import { SteeringTitle } from './SteeringTitle';

export type AgentSentReceivingContext =
  | { kind: 'project'; projectId: string }
  | { kind: 'bot'; botId: string };

export interface AgentSentTitleProps {
  agentSent: AgentSentInfo;
  receivingContext: AgentSentReceivingContext;
  steering?: boolean;
  layout?: 'block' | 'inline';
}

export function useAgentSentBot(
  agentSent: AgentSentInfo | undefined,
): BotIdentity | null {
  const botId =
    agentSent && !('kind' in agentSent) && agentSent.sender.kind === 'bot'
      ? agentSent.sender.botId
      : undefined;
  return useBotIdentity(botId);
}

type ChatAgentSentChatSender = Exclude<
  ChatAgentSentInfo['sender'],
  { kind: 'pipeline' }
>;

function sameProjectId(a: string, b: string): boolean {
  const parsedA = parseAuthorityQualifiedId(a);
  const parsedB = parseAuthorityQualifiedId(b);
  if (parsedA !== null && parsedB !== null) return a === b;
  return (parsedA?.localId ?? a) === (parsedB?.localId ?? b);
}

function agentSentSenderInReceivingContext(
  sender: ChatAgentSentChatSender,
  receivingContext: AgentSentReceivingContext,
): boolean {
  return sender.kind === 'bot'
    ? receivingContext.kind === 'bot' && sender.botId === receivingContext.botId
    : receivingContext.kind === 'project' &&
        sameProjectId(sender.projectId, receivingContext.projectId);
}

function agentSentCapturedSenderName(
  sender: ChatAgentSentChatSender,
  agentSent: ChatAgentSentInfo,
): string {
  const label = agentSent.projectLabel.trim();
  if (sender.kind === 'bot') {
    const botName = agentSent.botName?.trim() ?? '';
    if (botName !== '') return botName;
    return sender.botId === APP_ADVISOR_BOT_ID && label !== ''
      ? label
      : 'Unknown Bot';
  }
  return label || 'Unknown project';
}

export function useAgentSentBotTint(
  agentSent: AgentSentInfo | undefined,
): BotColor | null {
  const bot = useAgentSentBot(agentSent);
  return bot ? botTintColor(bot.glyph) : null;
}

export const AgentSentTitle = memo(function AgentSentTitle({
  agentSent,
  receivingContext,
  steering = false,
  layout = 'block',
}: AgentSentTitleProps): JSX.Element {
  return 'kind' in agentSent ? (
    <AgentSentMarker agentSent={agentSent} layout={layout} />
  ) : (
    <>
      {agentSent.sender.kind === 'pipeline' ? (
        <PipelineAgentSentTitle name={agentSent.chatTitle} layout={layout} />
      ) : (
        <ChatAgentSentTitle
          agentSent={agentSent}
          sender={agentSent.sender}
          receivingContext={receivingContext}
          layout={layout}
        />
      )}
      {steering ? <SteeringTitle /> : null}
    </>
  );
});

function PipelineAgentSentTitle({
  name,
  layout,
}: {
  name: string;
  layout: 'block' | 'inline';
}): JSX.Element {
  const inline = layout === 'inline';
  return (
    <span
      data-testid="agent-sent-title"
      data-sender="pipeline"
      className={
        inline ? AGENT_SENT_INLINE_TITLE_CLASS : AGENT_SENT_TITLE_CLASS
      }
    >
      <WorkflowIcon size="sm" className="shrink-0" aria-hidden="true" />
      <span className={`min-w-0 truncate ${REPLAY_MASK_CLASS}`}>{name}</span>
    </span>
  );
}

function ChatAgentSentTitle({
  agentSent,
  sender,
  receivingContext,
  layout,
}: {
  agentSent: ChatAgentSentInfo;
  sender: ChatAgentSentChatSender;
  receivingContext: AgentSentReceivingContext;
  layout: 'block' | 'inline';
}): JSX.Element {
  const inline = layout === 'inline';
  const titleClass = inline
    ? AGENT_SENT_INLINE_TITLE_CLASS
    : AGENT_SENT_TITLE_CLASS;
  const opener = useAgentSentSenderOpener();
  const bot = useAgentSentBot(agentSent);
  const sameContext = agentSentSenderInReceivingContext(
    sender,
    receivingContext,
  );
  const content = bot ? (
    <>
      <BotGlyph value={bot.glyph} botId={bot.botId} size="xs" />
      <BotName bot={bot} />
      <span aria-hidden="true" className="shrink-0">
        ·
      </span>
      <span
        className={`min-w-0 truncate ${REPLAY_MASK_CLASS}${inline ? '' : ' font-normal fg-tertiary'}`}
      >
        {agentSent.chatTitle}
      </span>
    </>
  ) : (
    <>
      <AgentIcon size="sm" className="shrink-0" aria-hidden="true" />
      <span className={`min-w-0 truncate ${REPLAY_MASK_CLASS}`}>
        {agentSent.chatTitle}
      </span>
      {!sameContext && (
        <>
          <span aria-hidden="true" className="shrink-0">
            ·
          </span>
          <span
            className={`min-w-0 truncate ${REPLAY_MASK_CLASS}${inline ? '' : ' font-normal fg-tertiary'}`}
          >
            {sender.kind === 'bot'
              ? agentSentCapturedSenderName(sender, agentSent)
              : agentSent.projectLabel}
          </span>
        </>
      )}
    </>
  );
  if (!opener?.canOpen(sender)) {
    return (
      <span data-testid="agent-sent-title" className={titleClass}>
        {content}
      </span>
    );
  }
  return (
    <ControlButton
      type="button"
      data-testid="agent-sent-title"
      presentation="agent-block-output"
      appearance={{ layout: inline ? 'line' : 'title', touch: 'contained' }}
      onClick={(event) => {
        event.stopPropagation();
        opener.open(sender);
      }}
    >
      {content}
    </ControlButton>
  );
}

function BotName({ bot }: { bot: BotIdentity }): JSX.Element {
  const color = botTintColor(bot.glyph);
  return color ? (
    <TintedBotName name={bot.name} color={color} />
  ) : (
    <span
      data-testid="agent-sent-bot-name"
      className={`min-w-0 truncate ${REPLAY_MASK_CLASS}`}
    >
      {bot.name}
    </span>
  );
}

function TintedBotName({
  name,
  color,
}: {
  name: string;
  color: BotColor;
}): JSX.Element {
  const { ref, colors } = useBotColors<HTMLSpanElement>(color);
  return (
    <span
      ref={ref}
      data-testid="agent-sent-bot-name"
      className={`min-w-0 truncate ${REPLAY_MASK_CLASS}`}
      style={colors ? { color: colors.ink } : undefined}
    >
      {name}
    </span>
  );
}

export type AgentSentFromLineSender =
  | { readonly kind: 'tool' }
  | {
      readonly kind: 'workflow';
      readonly name: string;
      readonly workflowId: string | null;
    }
  | {
      readonly kind: 'chat';
      readonly sender: ChatAgentSentChatSender;
      readonly sameContext: boolean;
      readonly kindLabel: 'Task' | 'Bot' | 'Chat' | 'Project';
      readonly name: string;
      readonly tooltip: string;
    };

export function agentSentFromLineSender(
  agentSent: AgentSentInfo,
  receivingContext: AgentSentReceivingContext,
): AgentSentFromLineSender {
  return 'kind' in agentSent
    ? { kind: 'tool' }
    : chatAgentSentFromLineSender(agentSent, receivingContext);
}

function chatAgentSentFromLineSender(
  agentSent: ChatAgentSentInfo,
  receivingContext: AgentSentReceivingContext,
): Exclude<AgentSentFromLineSender, { kind: 'tool' }> {
  const sender = agentSent.sender;
  const chatTitle = agentSent.chatTitle.trim();
  if (sender.kind === 'pipeline') {
    return {
      kind: 'workflow',
      name: chatTitle || 'Untitled workflow',
      workflowId:
        sender.automationId !== undefined
          ? `automation:${sender.automationId}`
          : sender.pipelineId !== undefined
            ? `pipeline:${sender.pipelineId}`
            : null,
    };
  }
  const sameContext = agentSentSenderInReceivingContext(
    sender,
    receivingContext,
  );
  return {
    kind: 'chat',
    sender,
    sameContext,
    kindLabel:
      sender.kind === 'bot'
        ? sameContext
          ? sender.taskId === BOT_PRIMARY_SCOPE_ID
            ? 'Chat'
            : 'Task'
          : 'Bot'
        : sameContext
          ? 'Chat'
          : 'Project',
    name: sameContext
      ? chatTitle || 'Untitled chat'
      : agentSentCapturedSenderName(sender, agentSent),
    tooltip: sameContext ? '' : chatTitle,
  };
}

export function agentSentFromLineKey(
  agentSent: AgentSentInfo,
  receivingContext: AgentSentReceivingContext,
): string {
  if ('kind' in agentSent) {
    return JSON.stringify(
      agentSent.kind === 'managed_delegate'
        ? [agentSent.kind, agentSent.delegationId, agentSent.title]
        : [
            agentSent.kind,
            agentSent.connectionId,
            agentSent.userId,
            agentSent.clientName,
            agentSent.verified,
          ],
    );
  }
  const line = agentSentFromLineSender(agentSent, receivingContext);
  if (line.kind !== 'chat') {
    return JSON.stringify(
      line.kind === 'workflow'
        ? [line.kind, line.workflowId, line.name]
        : [line.kind],
    );
  }
  const address = line.sender;
  return JSON.stringify([
    'chat',
    address.kind,
    address.kind === 'bot' ? address.botId : address.projectId,
    address.taskId,
    address.chatId,
    line.sameContext,
    line.kindLabel,
    line.name,
    line.tooltip,
  ]);
}

const AGENT_SENT_FROM_LINE_CLASS = `flex min-w-0 max-w-full items-center justify-start gap-1.5 whitespace-nowrap pb-1.5 pl-3 pt-1 ${CHAT_META_TEXT_CLASS}`;

export const AgentSentFromLine = memo(function AgentSentFromLine({
  agentSent,
  receivingContext,
}: {
  agentSent: AgentSentInfo;
  receivingContext: AgentSentReceivingContext;
}): JSX.Element {
  const opener = useAgentSentSenderOpener();
  const bot = useAgentSentBot(agentSent);
  if ('kind' in agentSent) {
    return (
      <div
        className={AGENT_SENT_FROM_LINE_CLASS}
        data-testid="agent-sent-from-line"
      >
        <AgentSentMarker agentSent={agentSent} layout="inline" />
      </div>
    );
  }
  const line = chatAgentSentFromLineSender(agentSent, receivingContext);
  const chatSender = line.kind === 'chat' ? line.sender : null;
  const kindLabel = line.kind === 'chat' ? line.kindLabel : 'Workflow';
  const glyph = bot ? (
    <BotGlyph value={bot.glyph} botId={bot.botId} size="xs" />
  ) : chatSender === null ? (
    <WorkflowIcon size="sm" className="shrink-0" aria-hidden="true" />
  ) : (
    <AgentIcon size="sm" className="shrink-0" aria-hidden="true" />
  );
  const name =
    line.kind === 'chat' && !line.sameContext && bot ? bot.name : line.name;
  const canOpen = chatSender !== null && opener?.canOpen(chatSender) === true;
  const tooltip = line.kind === 'chat' && line.tooltip !== '';
  const nameNode = (
    <span
      className={`inline-flex min-w-0 items-center gap-1 ${canOpen ? '' : 'fg-secondary'}`}
      tabIndex={tooltip && !canOpen ? 0 : undefined}
    >
      {glyph}
      <span className={`min-w-0 truncate ${REPLAY_MASK_CLASS}`}>{name}</span>
    </span>
  );
  return (
    <div
      className={AGENT_SENT_FROM_LINE_CLASS}
      data-testid="agent-sent-from-line"
    >
      <span className="shrink-0">Message from</span>
      <Tooltip
        label={
          <span className={REPLAY_MASK_CLASS}>
            {line.kind === 'chat' ? line.tooltip : ''}
          </span>
        }
        disabled={!tooltip}
        allowShrink
        className="min-w-0"
      >
        {canOpen && chatSender !== null ? (
          <ControlButton
            type="button"
            presentation="agent-block-output"
            appearance={{ layout: 'line', touch: 'contained' }}
            onClick={(event) => {
              event.stopPropagation();
              opener?.open(chatSender);
            }}
          >
            {nameNode}
          </ControlButton>
        ) : (
          nameNode
        )}
      </Tooltip>
      <Badge tone="neutral" size="compact" className="shrink-0">
        {kindLabel}
      </Badge>
    </div>
  );
});
