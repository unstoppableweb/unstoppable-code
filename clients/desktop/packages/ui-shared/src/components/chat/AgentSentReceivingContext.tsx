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

export const AGENT_SENT_RUN_MAX_MESSAGES = 20;

export interface AgentSentRun {
  readonly messageIds: readonly string[];
  readonly texts: readonly string[];
}

export interface AgentSentRuns {
  readonly continuations: ReadonlySet<string>;
  readonly unverifiedContinuations: ReadonlySet<string>;
  readonly continued: ReadonlySet<string>;
  readonly runs: ReadonlyMap<string, AgentSentRun>;
}

const NO_AGENT_SENT_RUNS: AgentSentRuns = {
  continuations: new Set(),
  unverifiedContinuations: new Set(),
  continued: new Set(),
  runs: new Map(),
};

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

export function AgentSentRunsContextProvider({
  runs,
  children,
}: {
  runs: AgentSentRuns;
  children: ReactNode;
}): JSX.Element {
  return <RunsContext.Provider value={runs}>{children}</RunsContext.Provider>;
}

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

export function useAgentSentContinuation(messageId: string): boolean {
  return useContext(RunsContext).continuations.has(messageId);
}

export function useAgentSentUnverifiedContinuation(messageId: string): boolean {
  return useContext(RunsContext).unverifiedContinuations.has(messageId);
}

export function useAgentSentContinued(messageId: string): boolean {
  return useContext(RunsContext).continued.has(messageId);
}

export function useAgentSentRun(messageId: string): AgentSentRun | undefined {
  return useContext(RunsContext).runs.get(messageId);
}
