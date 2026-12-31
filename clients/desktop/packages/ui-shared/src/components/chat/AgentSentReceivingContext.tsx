'use client';

import {
  createContext,
  useContext,
  useMemo,
  type JSX,
  type ReactNode,
} from 'react';
import {
  isExternalAgentSent,
  type AgentSentInfo,
} from '@canopy/protocol/remote-control/shell/external-agent-sender';
import {
  agentSentFromLineKey,
  type AgentSentReceivingContext,
} from './AgentSentTitle';

// Missing receiving identity must not suppress a sender label or marker.
const UNKNOWN_CONTEXT: AgentSentReceivingContext = {
  kind: 'project',
  projectId: '',
};
const ReceivingContext =
  createContext<AgentSentReceivingContext>(UNKNOWN_CONTEXT);

export function AgentSentReceivingContextProvider({
  receivingContext,
  children,
}: {
  receivingContext?: AgentSentReceivingContext;
  children: ReactNode;
}): JSX.Element {
  const inherited = useContext(ReceivingContext);
  return (
    <ReceivingContext.Provider value={receivingContext ?? inherited}>
      {children}
    </ReceivingContext.Provider>
  );
}

export function useAgentSentReceivingContext(
  explicit?: AgentSentReceivingContext,
): AgentSentReceivingContext {
  const inherited = useContext(ReceivingContext);
  return explicit ?? inherited;
}

/** A transcript message, as far as agent-sent run grouping reads it. */
export interface AgentSentRunMessage {
  readonly id: string;
  readonly role: string;
  readonly agentSent?: AgentSentInfo;
  readonly watcherFired?: unknown;
  readonly blocks: readonly {
    readonly type: string;
    readonly steering?: { readonly startsTurn: boolean };
    readonly asyncQuestionAnswer?: unknown;
  }[];
}

/**
 * Whether a user message is a steer the provider consumed inside a running
 * turn. A steer picked up after its turn settled starts a new turn, so it is
 * an ordinary prompt.
 */
export function isInTurnSteering(
  message: Pick<AgentSentRunMessage, 'blocks'>,
): boolean {
  return message.blocks.some(
    (block) =>
      block.type === 'text' &&
      block.steering !== undefined &&
      block.steering.startsTurn !== true,
  );
}

/**
 * Whether an agent-sent message joins runs and carries Read aloud. Only a
 * message drawn as a user bubble can: an answer to an agent's question draws
 * as that question's card instead, so it ends a run like any other row. A
 * watcher message keeps the look it has always had: its own line and time,
 * no Read aloud.
 */
export function agentSentReadAloudEligible(
  message: AgentSentRunMessage,
): boolean {
  return (
    message.role === 'user' &&
    message.agentSent !== undefined &&
    !message.watcherFired &&
    !message.blocks.some(
      (block) => block.type === 'text' && Boolean(block.asyncQuestionAnswer),
    )
  );
}

/**
 * The most messages one run holds. A longer stretch from one sender starts a
 * new run, with its own line, so every message of it stays in a run whose
 * Read aloud gives each message a fair share of one reading.
 */
export const AGENT_SENT_RUN_MAX_MESSAGES = 20;

/** A run of two or more back-to-back agent-sent messages from one sender. */
export interface AgentSentRun {
  /**
   * The run's messages, in order. Read aloud plays under the key of the
   * message whose footer started it; any later footer of a run that holds
   * that message shows and stops it, whichever end the run grew at.
   */
  readonly messageIds: readonly string[];
  /** Each message's own text, in order and untrimmed, without blank ones. */
  readonly texts: readonly string[];
}

/**
 * How back-to-back agent-sent messages from one sender render as a run: one
 * "Message from" line above the first and one footer under the last.
 */
export interface AgentSentRuns {
  /** Messages that continue the previous message's run: no "Message from" line. */
  readonly continuations: ReadonlySet<string>;
  /**
   * The continuations sent by an unverified external app. The run's first
   * message shows `Unverified app` on its line; each of these repeats it in
   * its own bubble. The run key holds the sender's verification, so every
   * message of a run is verified, or none is.
   */
  readonly unverifiedContinuations: ReadonlySet<string>;
  /** Messages the next message continues: their footer waits for the run's end. */
  readonly continued: ReadonlySet<string>;
  /** Each multi-message run, keyed by its last message, for its one Read aloud. */
  readonly runs: ReadonlyMap<string, AgentSentRun>;
}

const NO_AGENT_SENT_RUNS: AgentSentRuns = {
  continuations: new Set(),
  unverifiedContinuations: new Set(),
  continued: new Set(),
  runs: new Map(),
};

/**
 * The one place runs are built. `rows` are the rows a container draws now,
 * in draw order, after every fold has applied; `null` stands for anything
 * drawn between them that is not a message bubble (a fold line, a turn's
 * body, a step group), and ends a run. A row a fold hides is simply absent,
 * so it never splits a run that looks unbroken, and never carries the
 * footer of a run whose other messages stay drawn.
 *
 * Messages join while {@link agentSentFromLineKey} (the identity the
 * "Message from" line shows) stays the same and the run holds fewer than
 * {@link AGENT_SENT_RUN_MAX_MESSAGES}. `messageText` is a message's own text
 * as its bubble presents and copies it; a run keeps each message's text
 * apart, so the run reads as its messages would one by one.
 */
export function agentSentRuns<Message extends AgentSentRunMessage>(
  rows: readonly (Message | null)[],
  receivingContext: AgentSentReceivingContext,
  messageText: (message: Message) => string,
): AgentSentRuns {
  const continuations = new Set<string>();
  const unverifiedContinuations = new Set<string>();
  const continued = new Set<string>();
  const runs = new Map<string, AgentSentRun>();
  let previousKey: string | null = null;
  let previousId: string | null = null;
  let messageIds: string[] = [];
  let texts: string[] = [];
  const closeRun = (): void => {
    if (previousId !== null && messageIds.length > 1)
      runs.set(previousId, { messageIds, texts });
    messageIds = [];
    texts = [];
  };
  for (const message of rows) {
    const key =
      message?.agentSent && agentSentReadAloudEligible(message)
        ? agentSentFromLineKey(message.agentSent, receivingContext)
        : null;
    if (message === null || key === null) {
      closeRun();
      previousKey = null;
      previousId = message?.id ?? null;
      continue;
    }
    if (
      key !== previousKey ||
      messageIds.length >= AGENT_SENT_RUN_MAX_MESSAGES
    ) {
      closeRun();
    } else if (previousId !== null) {
      continuations.add(message.id);
      continued.add(previousId);
      const sender = message.agentSent;
      if (sender && isExternalAgentSent(sender) && !sender.verified)
        unverifiedContinuations.add(message.id);
    }
    messageIds.push(message.id);
    // Untrimmed: leading indentation can mark a message's first block.
    const text = messageText(message);
    if (text.trim().length > 0) texts.push(text);
    previousKey = key;
    previousId = message.id;
  }
  closeRun();
  return continuations.size === 0
    ? NO_AGENT_SENT_RUNS
    : { continuations, unverifiedContinuations, continued, runs };
}

/**
 * The message whose footer draws the run that holds `messageId`: the run's
 * last message, or `messageId` itself when it is in no multi-message run.
 * A run's one Read aloud and its Stop render there, so a list that unmounts
 * parts of itself keeps that message mounted while the run's reading plays.
 */
export function agentSentRunFooterId(
  runs: AgentSentRuns,
  messageId: string,
): string {
  for (const [footerId, run] of runs.runs) {
    if (run.messageIds.includes(messageId)) return footerId;
  }
  return messageId;
}

const RunsContext = createContext<AgentSentRuns>(NO_AGENT_SENT_RUNS);

/** Provides runs a container already built with {@link agentSentRuns}. */
export function AgentSentRunsContextProvider({
  runs,
  children,
}: {
  runs: AgentSentRuns;
  children: ReactNode;
}): JSX.Element {
  return <RunsContext.Provider value={runs}>{children}</RunsContext.Provider>;
}

/**
 * Builds the runs of `rows` (see {@link agentSentRuns}) with the receiving
 * context the bubbles under it read, and provides them. A turn's body
 * provides its own, so a message in it only groups with rows its own fold
 * shows or hides with it. `rows` and `messageText` should be stable between
 * renders that do not change them.
 */
export function AgentSentRunsProvider<Message extends AgentSentRunMessage>({
  rows,
  messageText,
  children,
}: {
  rows: readonly (Message | null)[];
  messageText: (message: Message) => string;
  children: ReactNode;
}): JSX.Element {
  const receivingContext = useContext(ReceivingContext);
  const runs = useMemo(
    () => agentSentRuns(rows, receivingContext, messageText),
    [rows, receivingContext, messageText],
  );
  return (
    <AgentSentRunsContextProvider runs={runs}>
      {children}
    </AgentSentRunsContextProvider>
  );
}

/** Whether this agent-sent message continues the previous message's run. */
export function useAgentSentContinuation(messageId: string): boolean {
  return useContext(RunsContext).continuations.has(messageId);
}

/** Whether this message continues an unverified external app's run. */
export function useAgentSentUnverifiedContinuation(messageId: string): boolean {
  return useContext(RunsContext).unverifiedContinuations.has(messageId);
}

/** Whether the next message continues this agent-sent message's run. */
export function useAgentSentContinued(messageId: string): boolean {
  return useContext(RunsContext).continued.has(messageId);
}

/** The whole run when this message ends a multi-message run. */
export function useAgentSentRun(messageId: string): AgentSentRun | undefined {
  return useContext(RunsContext).runs.get(messageId);
}
