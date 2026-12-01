'use client';

import {
  AGENT_SENT_INLINE_TITLE_CLASS,
  AGENT_SENT_TITLE_CLASS,
} from '../../primitives/control-button-shared';
import { ControlButton } from '../../primitives/Button';
import { memo, type JSX } from 'react';
import type { ChatAgentSentInfo } from '@canopy/protocol/remote-control/shell';
import type { AgentSentInfo } from '@canopy/protocol/remote-control/shell/external-agent-sender';
import type { BotColor } from '@canopy/protocol/bot-glyph';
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
  /**
   * The message steered a running turn. A Canopy chat sender's title shows the
   * steering title beside it; a tool sender's marker stands alone.
   */
  steering?: boolean;
  /**
   * `block` (the default) is the title row above a bubble. `inline` leads a
   * one-line queued row at the row's own text size, in the tertiary ink.
   */
  layout?: 'block' | 'inline';
}

/**
 * The live Bot that sent `agentSent`: `null` for any other sender, an unknown
 * or deleted Bot, or a host with no Bot directory (the `bots` experiment off).
 */
export function useAgentSentBot(
  agentSent: AgentSentInfo | undefined,
): BotIdentity | null {
  const botId =
    agentSent && !('kind' in agentSent) && agentSent.sender.kind === 'bot'
      ? agentSent.sender.botId
      : undefined;
  return useBotIdentity(botId);
}

/** The bubble tint of a message a Bot sent, or `null` for no tint. */
export function useAgentSentBotTint(
  agentSent: AgentSentInfo | undefined,
): BotColor | null {
  const bot = useAgentSentBot(agentSent);
  return bot ? botTintColor(bot.glyph) : null;
}

/**
 * The title row above a user message another agent sent, in the watcher
 * title's place. A Canopy chat sender shows its chat title, opening that chat
 * where the host can; a pipeline or automation shows its captured name; an
 * external MCP agent or a managed delegate shows its `Sent by` marker.
 */
export const AgentSentTitle = memo(function AgentSentTitle({
  agentSent,
  receivingContext,
  steering = false,
  layout = 'block',
}: AgentSentTitleProps): JSX.Element {
  // Only tool senders (external agents, managed delegates) carry a `kind`.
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

/**
 * The automation or pipeline name captured when the message was accepted.
 * Never a button: no host opens a run from a chat yet. `data-sender` carries
 * the kind only, never the name.
 */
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

/**
 * Captured labels are display text only, never authority. The host's opener
 * navigates by the sender's canonical address, never by its labels.
 */
function ChatAgentSentTitle({
  agentSent,
  sender,
  receivingContext,
  layout,
}: {
  agentSent: ChatAgentSentInfo;
  sender: Exclude<ChatAgentSentInfo['sender'], { kind: 'pipeline' }>;
  receivingContext: AgentSentReceivingContext;
  layout: 'block' | 'inline';
}): JSX.Element {
  const inline = layout === 'inline';
  const titleClass = inline
    ? AGENT_SENT_INLINE_TITLE_CLASS
    : AGENT_SENT_TITLE_CLASS;
  const opener = useAgentSentSenderOpener();
  const bot = useAgentSentBot(agentSent);
  const sameContext =
    sender.kind === 'bot'
      ? receivingContext.kind === 'bot' &&
        sender.botId === receivingContext.botId
      : receivingContext.kind === 'project' &&
        sender.projectId === receivingContext.projectId;
  // A live Bot sender shows its own identity in place of the agent icon and
  // the captured label; an unknown or deleted Bot keeps the captured title.
  const content = bot ? (
    <>
      <BotGlyph value={bot.glyph} size="xs" />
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
            {agentSent.projectLabel}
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
      presentation="agent-sent-title"
      appearance={{ inline: !!inline }}
      onClick={(event) => {
        // The bubble around the title has its own click behavior.
        event.stopPropagation();
        opener.open(sender);
      }}
    >
      {content}
    </ControlButton>
  );
}

/**
 * The Bot's name in its identity ink, which the shared helper adjusts for
 * contrast on every surface the title sits on. The default glyph has no
 * color, so its name keeps the title's own ink.
 */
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

/** Its own component, so the theme probe runs only for a colored name. */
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
