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

/** A Canopy chat sender: a project, Bot or cloud chat, never a pipeline. */
type ChatAgentSentChatSender = Exclude<
  ChatAgentSentInfo['sender'],
  { kind: 'pipeline' }
>;

/**
 * Whether the sender belongs to the receiving Bot or project: then its own
 * Task or chat names it, otherwise its Bot or project does.
 */
/**
 * Whether two project ids name the same project. A paired Desktop qualifies
 * the receiving project id with its device (`computer-<deviceId>:<id>`),
 * while the sender keeps the raw id it was captured with, so an id that is
 * qualified on one side only is compared by its local id. Two qualified ids
 * must match whole, so the same local id on two devices stays distinct.
 */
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

/**
 * The name a foreign sender shows when its live Bot is not resolved. A Bot
 * shows the name captured with the message (CAN-10391), so a deleted Bot
 * keeps its own name. The sender context captures the Orchestrator label as
 * every Bot's `projectLabel`, so without a captured name a Bot may show that
 * label only when it is Orchestrator; any other unresolved Bot is
 * "Unknown Bot", never another Bot's name. A project shows its captured
 * label. Captured labels are display text only, never authority.
 */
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

/**
 * Who a "Message from" line names, decided from the message and the
 * receiving Bot or project alone. The line renders from it, and
 * {@link agentSentFromLineKey} is built from it, so two messages share one
 * line exactly when their own lines would say and open the same thing.
 */
export type AgentSentFromLineSender =
  /** An external MCP agent or a managed delegate: its `Sent by` marker. */
  | { readonly kind: 'tool' }
  /**
   * A pipeline or automation, named by its captured name: the automation's
   * when `automationId` is set, otherwise the pipeline's. Never a step or a
   * run, so a workflow's steps share one line.
   */
  | {
      readonly kind: 'workflow';
      readonly name: string;
      readonly workflowId: string | null;
    }
  | {
      readonly kind: 'chat';
      /** The sender chat the line opens, by its canonical address. */
      readonly sender: ChatAgentSentChatSender;
      /** The sender belongs to the receiving Bot or project. */
      readonly sameContext: boolean;
      readonly kindLabel: 'Task' | 'Bot' | 'Chat' | 'Project';
      /**
       * A same-context sender's own chat title. A foreign sender's captured
       * Bot or project name, which a live Bot's name replaces on screen.
       */
      readonly name: string;
      /** The sender chat title the name's tooltip shows; '' for none. */
      readonly tooltip: string;
    };

export function agentSentFromLineSender(
  agentSent: AgentSentInfo,
  receivingContext: AgentSentReceivingContext,
): AgentSentFromLineSender {
  // Only tool senders (external agents, managed delegates) carry a `kind`.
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
  // A same-context sender is named by its own Task or chat. Any other sender
  // is named by its Bot or project, never the sending chat's title, which
  // the kind tag would present as a Bot's or project's name; that title is
  // the name's tooltip instead. A same-Bot sender is tagged by the scope it
  // was recorded in: the Bot's Home (Primary scope) is never a Task.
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

/**
 * The visible sender identity of an agent-sent message: equal for two
 * messages exactly when their "Message from" lines would name, tag, tooltip
 * and open the same sender. Back-to-back messages share one line only when
 * their keys are equal. A project id is compared the way the line compares
 * it (an authority-qualified id matches its local id), through
 * `sameContext`; the address keeps the id the sender was captured with.
 */
export function agentSentFromLineKey(
  agentSent: AgentSentInfo,
  receivingContext: AgentSentReceivingContext,
): string {
  if ('kind' in agentSent) {
    // The marker shows the tool sender's own identity.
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

// `max-w-full` caps the line at its column's width. On the phone tier the
// column right-aligns its rows, so the line sizes to its content and, without
// the cap, a long sender name would push "Message from" off-screen instead of
// truncating.
const AGENT_SENT_FROM_LINE_CLASS = `flex min-w-0 max-w-full items-center justify-start gap-1.5 whitespace-nowrap pb-1.5 pl-3 pt-1 ${CHAT_META_TEXT_CLASS}`;

/**
 * The quiet line above a message another agent sent: "Message from", the
 * sender's glyph and name, and its kind. It replaces the title row inside the
 * bubble; the sender chat's title moves to the name's tooltip. Every message
 * shows its own line.
 */
export const AgentSentFromLine = memo(function AgentSentFromLine({
  agentSent,
  receivingContext,
}: {
  agentSent: AgentSentInfo;
  receivingContext: AgentSentReceivingContext;
}): JSX.Element {
  const opener = useAgentSentSenderOpener();
  const bot = useAgentSentBot(agentSent);
  // Only tool senders (external agents, managed delegates) carry a `kind`.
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
    <BotGlyph value={bot.glyph} size="xs" />
  ) : chatSender === null ? (
    <WorkflowIcon size="sm" className="shrink-0" aria-hidden="true" />
  ) : (
    <AgentIcon size="sm" className="shrink-0" aria-hidden="true" />
  );
  // A live Bot names a foreign Bot sender in place of its captured name.
  const name =
    line.kind === 'chat' && !line.sameContext && bot ? bot.name : line.name;
  const canOpen = chatSender !== null && opener?.canOpen(chatSender) === true;
  // The sender chat's title is the name's tooltip, masked from session
  // replay, and opens on hover or keyboard focus. A name that is not a
  // button gets its own tab stop so the keyboard can reach the title. A
  // same-context sender already shows the chat title as its name.
  const tooltip = line.kind === 'chat' && line.tooltip !== '';
  const nameNode = (
    <span
      // A name that opens its chat takes the button's ink, which darkens on
      // hover.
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
              // The bubble below the line has its own click behavior.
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
      {/* The compact tag keeps the line as small as its text (DESIGN.md
          reserves compact badges for dense views; this one-line caption is
          one). */}
      <Badge tone="neutral" size="compact" className="shrink-0">
        {kindLabel}
      </Badge>
    </div>
  );
});
