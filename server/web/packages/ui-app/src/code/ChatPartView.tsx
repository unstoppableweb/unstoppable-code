'use client';
import { readAntigravityVerification } from '@canopy/protocol/session-recovery';
import { isClaudeAiCreditsFallbackErrorCode } from '@canopy/protocol/llm-gateway';
import {
  readCodexAccountModelAccessFailure,
  type CodexAccountModelAccessFailure,
} from '@canopy/protocol/auth-recovery';

import {
  isAgentDelegationCardData,
  type AgentDelegationCardData,
  type AgentDelegationSnapshot,
} from '@canopy/protocol/delegation';

import {
  createContext,
  memo,
  useCallback,
  useContext,
  type ComponentProps,
  type JSX,
  type ReactNode,
} from 'react';
import {
  readRemoteControlChatVoiceTurn,
  readTurnTimerAutoRoutedModelLabel,
  type RemoteControlAskUserQuestionAnswer,
  type RemoteControlAskUserQuestionState,
  type RemoteControlChatPart,
  type RemoteControlChatToolFamily,
} from '@canopy/protocol/remote-control/shell';
import type { TranscriptContentField } from '@canopy/protocol/canopy-core/core';
import {
  agentSecretToolRowLabel,
  AntigravityVerificationNotice,
  Markdown,
  ErrorBanner,
  ClaudeAiCreditsFallbackErrorNotice,
  CodexAccountModelNotice,
  TRANSCRIPT_MARKDOWN_OPTIONS,
  AgentBlockCard,
  AnsweredQuestionsBlock,
  AskUserQuestionCard,
  AskUserQuestionPreparingRow,
  CollapsibleBlock,
  CompactionInfoBlock,
  DeferredAccountProxySwitchPart,
  compactionHeadline,
  FileDeliverableCard,
  ChatVoiceTurn,
  ToolCallCard,
  TurnTimer,
  askUserQuestionResultEvidence,
  extractExitPlanModePlan,
  getToolDisplayInfo,
  getToolRowInput,
  getToolDisplayFamily,
  isAskUserQuestionToolName,
  markdownOptions,
  parseAskUserQuestionTexts,
  remoteControlAskUserQuestionRecordState,
  readToolCallResult,
  interruptedToolCallResult,
  ToolCallBody,
  resolveAskUserQuestionPresentation,
  SUBAGENT_UNTITLED_LABEL,
  type AgentBlockUsage,
  type AskUserQuestionDraft,
  type ToolCallResult,
  type TurnTerminalStatus,
  resolveTurnCompletionStatus,
  useSmoothStreaming,
  type PlanCopyState,
  TRANSCRIPT_PROSE_CLASS,
} from '@canopy/ui-shared/components';
import { stripOpaqueAgentCitationMarkers } from '@canopy/ui-shared/lib';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { OriginMarkerPart } from './OriginMarkerPart';
import { DotIcon, WrenchIcon } from '@canopy/ui-shared/icons';
import { ChatAssetImage } from './ChatMessageAttachments';
import { ManagedDelegationCard } from './ManagedDelegationCard';
import { overlayManagedDelegationSnapshot } from './managed-delegation-progress';
import { useSubagentChatActions } from './subagents/SubagentChatActionsContext';
import {
  DeferredToolOutput,
  ToolOutputReaderContext,
  type ToolOutputIdentity,
} from './DeferredToolOutput';
import { TranscriptReadHostContext } from './transcript-read-host-context';
import { ChatWorkflowStep } from './workflow-run/ChatWorkflowStep';
import {
  AgentCardTaskStopAction,
  agentPartTaskStoppable,
} from './agent-card-task-stop';
import {
  ChatToolResultPart,
  readChatToolResultVisual,
} from './ChatToolResultPart';
import { useClaudeModsSkippedHost } from '../capability/claude-mods/ClaudeModsSkippedHost';
import { DeferredClaudeModsSkippedPart } from '../capability/claude-mods/DeferredClaudeModsSkippedPart';

export const ToolTurnSettledContext = createContext(false);

export const ToolNamespaceContext = createContext<string | undefined>(
  undefined,
);

export interface ChatPartViewProps {
  readonly part: RemoteControlChatPart;
  readonly messageId?: string;
  readonly live?: boolean;
  readonly settled?: boolean;
  readonly terminalStatus?: TurnTerminalStatus;
  readonly appIcon?: ReactNode;
  readonly turnTimerStampAccessory?: ReactNode;
  readonly turnTimerHostTurnGap?: boolean;
  readonly turnTimerOutcomeInHeader?: boolean;
  readonly turnTimerTrailing?: ReactNode;
  readonly turnTimerCopyText?: string;
  readonly turnTimerReadAloud?: ReactNode;
  readonly turnTimerPlanCopy?: PlanCopyState;
  readonly turnTimerLiveLine?: ReactNode;
}

export interface AskUserQuestionRequestStatus {
  busy?: 'answer' | 'dismiss' | null;
  errorKind?: 'submit' | 'dismiss' | null;
}

export interface AskUserQuestionInteraction {
  readonly states: readonly RemoteControlAskUserQuestionState[];
  readonly disconnected?: boolean;
  readonly disabled?: boolean;
  readonly getRequestStatus?: (
    requestId: string,
  ) => AskUserQuestionRequestStatus | undefined;
  readonly renderMarkdown?: (markdown: string) => ReactNode;
  readonly onAnswer: (
    requestId: string,
    answers: RemoteControlAskUserQuestionAnswer[],
  ) => void;
  readonly onDismiss: (requestId: string) => void;
  readonly getDraft?: (requestId: string) => AskUserQuestionDraft | undefined;
  readonly onDraftChange?: (
    requestId: string,
    draft: AskUserQuestionDraft,
  ) => void;
}

const AskUserQuestionInteractionContext =
  createContext<AskUserQuestionInteraction | null>(null);

const NO_COMPOSER_QUESTIONS: readonly RemoteControlAskUserQuestionState[] = [];
const ComposerAskUserQuestionsContext = createContext(NO_COMPOSER_QUESTIONS);
const ComposerAsksQuestionsContext = createContext(false);

const EMPTY_WAITING_DELEGATION_IDS: ReadonlySet<string> = new Set();

export const ChatWaitingDelegationsContext = createContext<ReadonlySet<string>>(
  EMPTY_WAITING_DELEGATION_IDS,
);

export interface ManagedDelegationLiveState {
  readonly snapshot: (
    delegationId: string,
  ) => AgentDelegationSnapshot | undefined;
  readonly stop?: (delegationId: string) => Promise<boolean>;
  readonly epoch?: (delegationId: string) => number;
}

export const ManagedDelegationLiveContext =
  createContext<ManagedDelegationLiveState | null>(null);

export function AskUserQuestionInteractionProvider({
  value,
  composerQuestions = NO_COMPOSER_QUESTIONS,
  composerAsks = false,
  children,
}: {
  value: AskUserQuestionInteraction | null;
  composerQuestions?: readonly RemoteControlAskUserQuestionState[];
  composerAsks?: boolean;
  children: ReactNode;
}): JSX.Element {
  return (
    <AskUserQuestionInteractionContext.Provider value={value}>
      <ComposerAskUserQuestionsContext.Provider value={composerQuestions}>
        <ComposerAsksQuestionsContext.Provider value={composerAsks}>
          {children}
        </ComposerAsksQuestionsContext.Provider>
      </ComposerAskUserQuestionsContext.Provider>
    </AskUserQuestionInteractionContext.Provider>
  );
}

export function useAskUserQuestionInteraction(): AskUserQuestionInteraction | null {
  return useContext(AskUserQuestionInteractionContext);
}

export interface ModelAccessRecoveryInteraction {
  readonly canAct: (messageId: string) => boolean;
  readonly busyMessageId: string | null;
  readonly onUseFallback: (
    messageId: string,
    fallbackModel: string,
  ) => Promise<void>;
}

const ModelAccessRecoveryInteractionContext =
  createContext<ModelAccessRecoveryInteraction | null>(null);

export function ModelAccessRecoveryInteractionProvider({
  value,
  children,
}: {
  value: ModelAccessRecoveryInteraction | null;
  children: ReactNode;
}): JSX.Element {
  return (
    <ModelAccessRecoveryInteractionContext.Provider value={value}>
      {children}
    </ModelAccessRecoveryInteractionContext.Provider>
  );
}

export function useModelAccessRecoveryInteraction(): ModelAccessRecoveryInteraction | null {
  return useContext(ModelAccessRecoveryInteractionContext);
}

function ModelAccessFailurePart({
  failure,
  messageId,
}: {
  failure: CodexAccountModelAccessFailure;
  messageId: string | undefined;
}): JSX.Element {
  const interaction = useModelAccessRecoveryInteraction();
  const fallbackModel = failure.fallbackModel;
  const actionable =
    interaction !== null &&
    messageId !== undefined &&
    fallbackModel !== undefined;
  return (
    <CodexAccountModelNotice
      failure={failure}
      dataTestId="remote-control-chat-codex-account-model-notice"
      {...(actionable
        ? {
            onUseFallback: (): void => {
              void interaction.onUseFallback(messageId, fallbackModel);
            },
            busy: interaction.busyMessageId === messageId,
            disabled: !interaction.canAct(messageId),
          }
        : {})}
    />
  );
}

export interface DeliverableRef {
  readonly deliverableId: string;
  readonly filename: string;
  readonly sizeBytes: number;
  readonly mediaType: string;
  readonly contentSha256: string;
}

export interface DeliverableInteraction {
  readonly onDownload: (deliverable: DeliverableRef) => void;
  readonly onOpen: (deliverable: DeliverableRef) => void;
}

const DeliverableInteractionContext =
  createContext<DeliverableInteraction | null>(null);

export function DeliverableInteractionProvider({
  value,
  children,
}: {
  value: DeliverableInteraction | null;
  children: ReactNode;
}): JSX.Element {
  return (
    <DeliverableInteractionContext.Provider value={value}>
      {children}
    </DeliverableInteractionContext.Provider>
  );
}

const TurnWorkingStatusContext = createContext<string | null>(null);

export function TurnWorkingStatusProvider({
  value,
  children,
}: {
  value: string | null;
  children: ReactNode;
}): JSX.Element {
  return (
    <TurnWorkingStatusContext.Provider value={value}>
      {children}
    </TurnWorkingStatusContext.Provider>
  );
}

export function useTurnWorkingStatus(): string | null {
  return useContext(TurnWorkingStatusContext);
}

function readDeliverable(data: Record<string, unknown>): DeliverableRef | null {
  const raw = data['deliverable'];
  if (!isRecord(raw)) return null;
  const deliverableId = readString(raw, 'deliverableId');
  const filename = readString(raw, 'filename');
  const sizeBytes = readNumber(raw, 'sizeBytes');
  const mediaType = readString(raw, 'mediaType');
  const contentSha256 = readString(raw, 'contentSha256');
  if (
    deliverableId === undefined ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      deliverableId,
    ) ||
    filename === undefined ||
    filename.length === 0 ||
    sizeBytes === undefined ||
    !Number.isSafeInteger(sizeBytes) ||
    sizeBytes < 0 ||
    mediaType === undefined ||
    mediaType.length === 0 ||
    contentSha256 === undefined ||
    !/^[a-f0-9]{64}$/.test(contentSha256)
  ) {
    return null;
  }
  return { deliverableId, filename, sizeBytes, mediaType, contentSha256 };
}

export const CHAT_PART_REPLAY_POLICY = {
  mcp_activation: 'blocked',
  text: 'blocked',
  tool_use: 'content-blocked',
  tool_result: 'content-blocked',
  thinking: 'content-blocked',
  attachment: 'content-blocked',
  image: 'content-blocked',
  agent: 'content-blocked',
  turn_timer: 'content-blocked',
  steering: 'blocked',
  prompt_source: 'blocked',
  compaction: 'content-blocked',
  account_switch: 'blocked',
  mods_skipped: 'blocked',
  voice_turn: 'content-blocked',
  hook_start: 'blocked',
  automation_start: 'blocked',
  terminal_sync_warning: 'blocked',
  session_restart: 'blocked',
  revert: 'content-blocked',
  rebase_resolution: 'content-blocked',
  pull_request_workflow: 'content-blocked',
  safety_denial: 'content-blocked',
} as const satisfies Record<
  RemoteControlChatPart['kind'],
  'blocked' | 'content-blocked'
>;
const PART_KINDS: ReadonlySet<string> = new Set(
  Object.keys(CHAT_PART_REPLAY_POLICY),
);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readString(
  record: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = record[key];
  return typeof value === 'string' ? value : undefined;
}

function readNumber(
  record: Record<string, unknown>,
  key: string,
): number | undefined {
  const value = record[key];
  return typeof value === 'number' ? value : undefined;
}

function partData(part: RemoteControlChatPart): Record<string, unknown> {
  return isRecord(part.data) ? part.data : {};
}

function readPartText(data: Record<string, unknown>): string {
  return (
    readString(data, 'text') ??
    readString(data, 'content') ??
    readString(data, 'output') ??
    readString(data, 'summary') ??
    ''
  );
}

function readToolResult(data: Record<string, unknown>): ToolCallResult | null {
  return readToolCallResult(data['result']);
}

function rowFieldIdentity(
  value: unknown,
): Extract<ToolOutputIdentity, { kind: 'row' }> | undefined {
  if (
    !isRecord(value) ||
    typeof value.messageId !== 'string' ||
    typeof value.blockOrdinal !== 'number' ||
    !Number.isSafeInteger(value.blockOrdinal) ||
    value.blockOrdinal < 0 ||
    !isTranscriptContentField(value.field)
  )
    return undefined;
  return {
    kind: 'row',
    messageId: value.messageId,
    blockOrdinal: value.blockOrdinal,
    field: value.field,
  };
}

function isTranscriptContentField(
  value: unknown,
): value is TranscriptContentField {
  return (
    value === 'output' ||
    value === 'input' ||
    value === 'text' ||
    value === 'partialText' ||
    value === 'finalText'
  );
}

function ToolOutputSlot({
  identity,
  toolName,
  input,
  result,
}: {
  readonly identity: ToolOutputIdentity;
  readonly toolName: string;
  readonly input: string;
  readonly result: ToolCallResult;
}): JSX.Element | null {
  return (
    <ToolCallBody
      toolName={toolName}
      input={input}
      result={result}
      output={
        <DeferredToolOutput
          identity={identity}
          preview={result.content}
          isError={result.kind === 'error'}
        />
      }
    />
  );
}

const PLAN_PROSE_CLASSES = TRANSCRIPT_PROSE_CLASS;
const PLAN_MARKDOWN_OPTIONS = markdownOptions();

function readToolInput(data: Record<string, unknown>): string {
  const raw = data['input'];
  if (typeof raw === 'string') {
    return raw;
  }
  if (raw === undefined || raw === null) {
    return '';
  }
  try {
    return JSON.stringify(raw);
  } catch {
    return '';
  }
}

function readAgentUsage(
  data: Record<string, unknown>,
): AgentBlockUsage | undefined {
  const raw = data['usage'];
  if (!isRecord(raw)) {
    return undefined;
  }
  const usage: AgentBlockUsage = {
    inputTokens: readNumber(raw, 'inputTokens'),
    outputTokens: readNumber(raw, 'outputTokens'),
    cacheReadInputTokens: readNumber(raw, 'cacheReadInputTokens'),
    cacheCreationInputTokens: readNumber(raw, 'cacheCreationInputTokens'),
    toolUses: readNumber(raw, 'toolUses'),
    apiCalls: readNumber(raw, 'apiCalls'),
    durationMs: readNumber(raw, 'durationMs'),
    contextTokens: readNumber(raw, 'contextTokens'),
    contextWindow: readNumber(raw, 'contextWindow'),
    totalCostUsd: readNumber(raw, 'totalCostUsd'),
    model: readString(raw, 'model'),
  };
  return Object.values(usage).some((value) => value !== undefined)
    ? usage
    : undefined;
}

function isPartKind(kind: string): kind is RemoteControlChatPart['kind'] {
  return PART_KINDS.has(kind);
}

function coercePart(value: unknown): RemoteControlChatPart | null {
  if (!isRecord(value)) {
    return null;
  }
  const kind = value['kind'];
  if (typeof kind !== 'string' || !isPartKind(kind)) {
    return null;
  }
  const toolFamily = value['toolFamily'];
  const locator =
    kind === 'tool_result'
      ? rowFieldIdentity(value['outputLocator'])
      : undefined;
  const outputLocator: RemoteControlChatPart['outputLocator'] =
    locator?.field === 'output'
      ? {
          messageId: locator.messageId,
          blockOrdinal: locator.blockOrdinal,
          field: 'output',
        }
      : undefined;
  return {
    kind,
    data: value['data'],
    ...(outputLocator ? { outputLocator } : {}),
    ...(typeof toolFamily === 'string' && isToolFamily(toolFamily)
      ? { toolFamily }
      : {}),
  };
}

export function readAgentSubParts(
  data: Record<string, unknown>,
): RemoteControlChatPart[] {
  const blocks = data['subBlocks'];
  return Array.isArray(blocks)
    ? blocks.map(coercePart).filter((part) => part !== null)
    : [];
}

const TOOL_FAMILY_FLAGS: Record<RemoteControlChatToolFamily, true> = {
  read: true,
  edit: true,
  write: true,
  plan: true,
  bash: true,
  grep: true,
  glob: true,
  todo: true,
  web: true,
  agent: true,
  'ask-user': true,
  'script-output': true,
  skill: true,
  monitor: true,
  claude: true,
  watcher: true,
  canopy: true,
  graph: true,
  'app-advisor': true,
  'pipeline-editor': true,
  'computer-use': true,
  unknown: true,
};
const TOOL_FAMILIES: ReadonlySet<string> = new Set(
  Object.keys(TOOL_FAMILY_FLAGS),
);

function isToolFamily(value: string): value is RemoteControlChatToolFamily {
  return TOOL_FAMILIES.has(value);
}

function ManagedAgentPart({
  delegation: committed,
  children,
}: {
  readonly delegation: AgentDelegationCardData;
  readonly children?: ReactNode;
}): JSX.Element {
  const { onOpenSubagentChat } = useSubagentChatActions();
  const transcriptHost = useContext(TranscriptReadHostContext);
  const waitingDelegations = useContext(ChatWaitingDelegationsContext);
  const live = useContext(ManagedDelegationLiveContext);
  const delegation = live
    ? overlayManagedDelegationSnapshot(
        committed,
        live.snapshot(committed.delegationId),
      )
    : committed;
  const stopDelegation = live?.stop;
  const onStop = useCallback(
    (): Promise<boolean> =>
      stopDelegation === undefined
        ? Promise.resolve(false)
        : stopDelegation(delegation.delegationId),
    [delegation.delegationId, stopDelegation],
  );
  const onOpenChat = useCallback((): void => {
    onOpenSubagentChat?.({
      kind: 'managed',
      id: delegation.delegationId,
      title: delegation.description || SUBAGENT_UNTITLED_LABEL,
    });
  }, [delegation.delegationId, delegation.description, onOpenSubagentChat]);

  return (
    <ManagedDelegationCard
      delegation={delegation}
      runGeneration={delegation.runGeneration ?? 1}
      waitingOnParent={waitingDelegations.has(delegation.delegationId)}
      {...(stopDelegation !== undefined ? { onStop } : {})}
      {...(onOpenSubagentChat ? { onOpenChat } : {})}
      source={transcriptHost?.source}
      renderRows={transcriptHost?.renderRows}
      hint={
        transcriptHost
          ? {
              epoch:
                transcriptHost.epoch +
                (live?.epoch?.(delegation.delegationId) ?? 0),
              streamRevision: delegation.streamRevision,
            }
          : undefined
      }
    >
      {children}
    </ManagedDelegationCard>
  );
}

type NativeAgentPartProps = Omit<
  ComponentProps<typeof AgentBlockCard>,
  'onOpenChat' | 'toolUseId' | 'headerAction'
> & {
  readonly toolUseId: string | undefined;
  readonly callId?: string;
  readonly stoppableTaskId?: string;
};

function NativeAgentPart({
  toolUseId,
  callId,
  stoppableTaskId,
  ...cardProps
}: NativeAgentPartProps): JSX.Element {
  const { onOpenSubagentChat } = useSubagentChatActions();
  const title = cardProps.description || SUBAGENT_UNTITLED_LABEL;
  const onOpenChat = useCallback((): void => {
    if (toolUseId === undefined) return;
    onOpenSubagentChat?.({ kind: 'claude-native', id: toolUseId, title });
  }, [onOpenSubagentChat, title, toolUseId]);

  return (
    <AgentBlockCard
      {...cardProps}
      toolUseId={callId}
      {...(stoppableTaskId === undefined
        ? {}
        : {
            headerAction: <AgentCardTaskStopAction taskId={stoppableTaskId} />,
          })}
      {...(onOpenSubagentChat && toolUseId !== undefined ? { onOpenChat } : {})}
    />
  );
}

function ChatPartViewImpl(props: ChatPartViewProps): JSX.Element {
  const content = <ChatPartContent {...props} />;
  return CHAT_PART_REPLAY_POLICY[props.part.kind] === 'blocked' ? (
    <div className={`${REPLAY_BLOCK_CLASS} empty:hidden`}>{content}</div>
  ) : (
    content
  );
}

function ChatPartContent({
  part,
  messageId,
  appIcon,
  live,
  settled = false,
  terminalStatus,
  turnTimerStampAccessory,
  turnTimerHostTurnGap = false,
  turnTimerOutcomeInHeader,
  turnTimerTrailing,
  turnTimerLiveLine,
  turnTimerCopyText,
  turnTimerReadAloud,
  turnTimerPlanCopy,
}: ChatPartViewProps): JSX.Element | null {
  const deliverableInteraction = useContext(DeliverableInteractionContext);
  const workingStatus = useContext(TurnWorkingStatusContext);
  const data = partData(part);
  const askUserInteraction = useAskUserQuestionInteraction();
  const composerQuestions = useContext(ComposerAskUserQuestionsContext);
  const transcriptHost = useContext(TranscriptReadHostContext);
  const composerAsks = useContext(ComposerAsksQuestionsContext);
  const outputReader = useContext(ToolOutputReaderContext);
  const turnSettled = useContext(ToolTurnSettledContext);
  const trustedMcpNamespace = useContext(ToolNamespaceContext);
  const toolScope =
    trustedMcpNamespace === undefined ? undefined : { trustedMcpNamespace };
  const modsSkippedHost = useClaudeModsSkippedHost();
  const smoothStreaming = useSmoothStreaming();

  switch (part.kind) {
    case 'mcp_activation':
      return null;
    case 'thinking': {
      const thought = readPartText(data);
      if (thought.trim().length === 0) return null;
      return (
        <CollapsibleBlock
          label="Thinking"
          doneLabel="Thought"
          running={live === true && !settled}
          content={thought}
        />
      );
    }

    case 'tool_use': {
      const toolName =
        readString(data, 'toolName') ?? readString(data, 'name') ?? 'tool';
      const input = readToolInput(data);
      const family = getToolDisplayFamily(
        toolName,
        input,
        part.toolFamily,
        toolScope,
      );
      const { label: derivedLabel } = getToolDisplayInfo(
        toolName,
        input,
        toolScope,
      );
      const result = readToolResult(data);
      const label =
        agentSecretToolRowLabel(
          toolName,
          input,
          result
            ? { text: result.content, isError: result.kind !== 'text' }
            : null,
        ) ?? derivedLabel;
      const rawResult = data['result'];
      const identity = isRecord(rawResult)
        ? rowFieldIdentity(rawResult.outputLocator)
        : undefined;
      const outputSlot =
        outputReader && identity && result ? (
          <ToolOutputSlot
            identity={identity}
            toolName={toolName}
            input={getToolRowInput(toolName, input, toolScope)}
            result={result}
          />
        ) : undefined;

      if (toolName === 'EnterPlanMode') return null;
      if (toolName === 'ExitPlanMode') {
        const plan = extractExitPlanModePlan(input);
        if (plan) {
          return (
            <div
              className={`${REPLAY_BLOCK_CLASS} ${PLAN_PROSE_CLASSES}`}
              data-testid="chat-part-plan"
            >
              <Markdown options={PLAN_MARKDOWN_OPTIONS} streaming={live}>
                {plan}
              </Markdown>
            </div>
          );
        }
      }

      if (family === 'ask-user' && isAskUserQuestionToolName(toolName)) {
        const toolUseId =
          readString(data, 'toolUseId') ?? readString(data, 'tool_use_id');
        const presentation = resolveAskUserQuestionPresentation(
          askUserQuestionResultEvidence(result, input),
          remoteControlAskUserQuestionRecordState(
            [...(askUserInteraction?.states ?? []), ...composerQuestions],
            {
              toolName,
              toolUseId,
              questionTexts: parseAskUserQuestionTexts(input),
            },
          ),
          live,
        );
        switch (presentation.kind) {
          case 'awaiting': {
            const pending = presentation.record;
            if (
              !askUserInteraction ||
              composerAsks ||
              composerQuestions.includes(pending)
            ) {
              return null;
            }
            const status = askUserInteraction.getRequestStatus?.(
              pending.requestId,
            );
            const { onDraftChange } = askUserInteraction;
            return (
              <div data-tool-use-id={toolUseId}>
                <AskUserQuestionCard
                  state={pending}
                  draft={askUserInteraction.getDraft?.(pending.requestId)}
                  onDraftChange={
                    onDraftChange
                      ? (draft): void => onDraftChange(pending.requestId, draft)
                      : undefined
                  }
                  renderMarkdown={askUserInteraction.renderMarkdown}
                  disconnected={askUserInteraction.disconnected}
                  disabled={askUserInteraction.disabled}
                  busy={status?.busy ?? null}
                  errorKind={status?.errorKind ?? null}
                  onSubmit={(answers): void =>
                    askUserInteraction.onAnswer(pending.requestId, answers)
                  }
                  onDismiss={(): void =>
                    askUserInteraction.onDismiss(pending.requestId)
                  }
                />
              </div>
            );
          }
          case 'preparing':
            return <AskUserQuestionPreparingRow />;
          case 'answered':
            return <AnsweredQuestionsBlock answers={presentation.answers} />;
          case 'settled':
            return (
              <ToolCallCard
                toolFamily={family}
                toolName={toolName}
                appIcon={appIcon}
                label={label}
                input={input}
                result={result}
                expandedSlot={outputSlot}
                status={presentation.status}
                dataTestId="chat-tool-call"
              />
            );
          case 'result':
            break;
        }
      }

      const toolUseId =
        readString(data, 'toolUseId') ?? readString(data, 'tool_use_id');
      const settledResult =
        result ?? (turnSettled ? interruptedToolCallResult() : null);
      const toolRow = (
        <ToolCallCard
          toolFamily={family}
          toolName={toolName}
          appIcon={appIcon}
          label={label}
          input={getToolRowInput(toolName, input, toolScope)}
          result={settledResult}
          expandedSlot={outputSlot}
          dataTestId="chat-tool-call"
          toolUseId={toolUseId}
        />
      );
      if (toolName === 'Workflow')
        return (
          <ChatWorkflowStep
            scope={transcriptHost?.source.scope}
            toolUseId={toolUseId}
            input={input}
            result={settledResult}
            fallback={toolRow}
          />
        );
      return toolRow;
    }

    case 'tool_result': {
      const identity = rowFieldIdentity(part.outputLocator);
      const visual = readChatToolResultVisual(part.data, messageId);
      if (identity && outputReader) {
        const result: ToolCallResult = {
          kind: data['isError'] === true ? 'error' : 'text',
          content: readPartText(data),
        };
        return (
          <>
            <ToolCallCard
              toolName={readString(data, 'toolName') ?? 'Tool'}
              label="Tool result"
              icon={<WrenchIcon />}
              result={result}
              expandedSlot={
                <ToolOutputSlot
                  identity={identity}
                  toolName="Tool"
                  input=""
                  result={result}
                />
              }
              dataTestId="chat-tool-call"
            />
            {visual && <ChatToolResultPart content="" visual={visual} />}
          </>
        );
      }
      return (
        <ChatToolResultPart content={readPartText(data)} visual={visual} />
      );
    }

    case 'text': {
      const verification = readAntigravityVerification(
        data.antigravityVerification,
      );
      if (verification) {
        return <AntigravityVerificationNotice verification={verification} />;
      }
      if (typeof data.providerErrorDetails === 'string') {
        return (
          <div data-chat-notice>
            <ErrorBanner
              errorSource="chat-provider-error-part"
              error={readPartText(data)}
              details={data.providerErrorDetails}
              testId="chat-provider-error"
            />
          </div>
        );
      }
      if (isClaudeAiCreditsFallbackErrorCode(data.errorCode)) {
        return <ClaudeAiCreditsFallbackErrorNotice />;
      }
      const modelAccessFailure = readCodexAccountModelAccessFailure(
        data.modelAccessFailure,
      );
      if (modelAccessFailure) {
        return (
          <ModelAccessFailurePart
            failure={modelAccessFailure}
            messageId={messageId}
          />
        );
      }
      return (
        <div className={`${REPLAY_BLOCK_CLASS} ${TRANSCRIPT_PROSE_CLASS}`}>
          <Markdown
            options={TRANSCRIPT_MARKDOWN_OPTIONS}
            streaming={smoothStreaming && live === true}
          >
            {stripOpaqueAgentCitationMarkers(readPartText(data))}
          </Markdown>
        </div>
      );
    }
    case 'agent': {
      const subParts = readAgentSubParts(data);
      const subBlocks =
        subParts.length > 0
          ? subParts
              .filter(
                (part) =>
                  !(
                    isAgentDelegationCardData(data.delegation) &&
                    part.kind === 'text' &&
                    typeof part.data === 'object' &&
                    part.data !== null &&
                    'text' in part.data &&
                    typeof part.data.text === 'string' &&
                    part.data.text.trim() === data.delegation.finalText?.trim()
                  ),
              )
              .map((sub, i) => (
                <ChatPartViewImpl
                  key={`${sub.kind}-${i}`}
                  part={sub}
                  appIcon={appIcon}
                />
              ))
          : undefined;
      if (isAgentDelegationCardData(data.delegation)) {
        return (
          <ToolTurnSettledContext.Provider value={false}>
            <ManagedAgentPart delegation={data.delegation}>
              {subBlocks}
            </ManagedAgentPart>
          </ToolTurnSettledContext.Provider>
        );
      }
      const omittedSubBlocks = readNumber(data, 'omittedSubBlocks') ?? 0;
      const truncatedNotice =
        data['subBlocksTruncated'] === true ? (
          <div
            key="subblocks-truncated"
            className="text-3xs fg-secondary"
            data-testid="chat-agent-subblocks-truncated"
          >
            {omittedSubBlocks === 0
              ? "Earlier items aren't available here"
              : omittedSubBlocks === 1
                ? "1 earlier item isn't available here"
                : `${omittedSubBlocks} earlier items aren't available here`}
          </div>
        ) : null;
      const provider = data['provider'];
      const toolUseId = readString(data, 'toolUseId');
      const claude = provider === undefined || provider === 'claude';
      return (
        <ToolTurnSettledContext.Provider value={false}>
          <NativeAgentPart
            toolUseId={claude && toolUseId ? toolUseId : undefined}
            {...(claude &&
            data['isRunning'] === true &&
            agentPartTaskStoppable(data)
              ? { stoppableTaskId: data.taskId }
              : {})}
            subagentType={readString(data, 'subagentType') ?? 'agent'}
            description={readString(data, 'description')}
            runInBackground={data['runInBackground'] === true}
            prompt={readString(data, 'prompt')}
            result={readString(data, 'result')}
            usage={readAgentUsage(data)}
            subBlocks={
              truncatedNotice === null
                ? subBlocks
                : [truncatedNotice, ...(subBlocks ?? [])]
            }
            isRunning={data['isRunning'] === true}
            isError={data['isError'] === true}
            model={readString(data, 'model')}
            reasoningEffort={readString(data, 'reasoningEffort')}
            dataTestId="chat-agent-block"
            callId={toolUseId}
          />
        </ToolTurnSettledContext.Provider>
      );
    }

    case 'turn_timer': {
      const startedAt = readNumber(data, 'startedAt');
      const completedAt = readNumber(data, 'completedAt') ?? null;
      const pausedAt = readNumber(data, 'pausedAt') ?? null;
      const resumedAt = readNumber(data, 'resumedAt') ?? null;
      const accumulatedPausedDurationMs = readNumber(
        data,
        'accumulatedPausedDurationMs',
      );
      const autoRoutedModelLabel = readTurnTimerAutoRoutedModelLabel(data);
      const endReason = readString(data, 'endReason');
      const timerStatus = resolveTurnCompletionStatus({
        settled: completedAt != null,
        recorded:
          terminalStatus === 'failed' || terminalStatus === 'cancelled'
            ? terminalStatus
            : endReason === 'failed' || endReason === 'cancelled'
              ? endReason
              : terminalStatus === 'interrupted' || endReason === 'interrupted'
                ? 'interrupted'
                : undefined,
      });
      const timerTrailing =
        turnTimerTrailing == null ? undefined : <>{turnTimerTrailing}</>;
      if (completedAt == null && live === false) {
        return null;
      }
      return completedAt == null ? (
        <TurnTimer
          startedAt={startedAt}
          pausedAt={pausedAt}
          resumedAt={resumedAt}
          accumulatedPausedDurationMs={accumulatedPausedDurationMs}
          isStreaming={true}
          hostTurnGap={turnTimerHostTurnGap}
          trailing={timerTrailing}
          liveLine={turnTimerLiveLine}
          {...(workingStatus === null ? {} : { workingLabel: workingStatus })}
        />
      ) : (
        <TurnTimer
          startedAt={startedAt}
          pausedAt={pausedAt}
          resumedAt={resumedAt}
          accumulatedPausedDurationMs={accumulatedPausedDurationMs}
          finishedAt={completedAt}
          stampAccessory={turnTimerStampAccessory}
          {...(turnTimerCopyText !== undefined
            ? { copyText: turnTimerCopyText }
            : {})}
          {...(turnTimerReadAloud != null
            ? { readAloud: turnTimerReadAloud }
            : {})}
          {...(turnTimerPlanCopy !== undefined
            ? { planCopy: turnTimerPlanCopy }
            : {})}
          {...(autoRoutedModelLabel !== undefined
            ? { modelLabel: autoRoutedModelLabel }
            : {})}
          hostTurnGap={turnTimerHostTurnGap}
          completionStatus={timerStatus}
          outcomeInHeader={turnTimerOutcomeInHeader}
          isStreaming={false}
          trailing={timerTrailing}
        />
      );
    }

    case 'steering':
    case 'prompt_source':
      return null;

    case 'attachment': {
      const deliverable = readDeliverable(data);
      if (deliverable !== null && deliverableInteraction !== null) {
        return (
          <FileDeliverableCard
            filename={deliverable.filename}
            sizeBytes={deliverable.sizeBytes}
            onDownload={(): void =>
              deliverableInteraction.onDownload(deliverable)
            }
            onOpen={(): void => deliverableInteraction.onOpen(deliverable)}
          />
        );
      }
      const text = readPartText(data);
      return text ? (
        <CollapsibleBlock
          label="Attachment"
          content={text}
          icon={<DotIcon />}
        />
      ) : null;
    }
    case 'image': {
      const assetId = readString(data, 'assetId');
      if (assetId) {
        return (
          <ChatAssetImage
            reference={{
              assetId,
              mediaType: readString(data, 'mediaType'),
              filename: readString(data, 'filename'),
            }}
          />
        );
      }
      const text = readPartText(data);
      return text ? (
        <CollapsibleBlock label="Image" content={text} icon={<DotIcon />} />
      ) : null;
    }

    case 'compaction': {
      const occurredAt = readNumber(data, 'occurredAt');
      if (occurredAt === undefined) return null;
      return (
        <CompactionInfoBlock
          headline={compactionHeadline(
            readString(data, 'provider') ?? 'claude',
            readString(data, 'interfaceMode'),
          )}
          timestamp={occurredAt}
          summary={readString(data, 'summary')}
        />
      );
    }

    case 'account_switch':
      return <DeferredAccountProxySwitchPart data={data} />;

    case 'mods_skipped':
      return (
        <DeferredClaudeModsSkippedPart
          data={data}
          {...(modsSkippedHost?.context !== undefined
            ? { context: modsSkippedHost.context }
            : {})}
          {...(modsSkippedHost?.onOpenDetails !== undefined
            ? { onOpenDetails: modsSkippedHost.onOpenDetails }
            : {})}
        />
      );

    case 'voice_turn': {
      const turn = readRemoteControlChatVoiceTurn(data);
      return turn ? (
        <ChatVoiceTurn speaker={turn.speaker} text={turn.text} />
      ) : null;
    }

    case 'hook_start':
    case 'automation_start':
    case 'terminal_sync_warning':
    case 'session_restart':
    case 'revert':
    case 'rebase_resolution':
    case 'pull_request_workflow':
    case 'safety_denial':
      return <OriginMarkerPart kind={part.kind} data={data} />;

    default: {
      part.kind satisfies never;
      return null;
    }
  }
}

export const ChatPartView = memo(ChatPartViewImpl);
