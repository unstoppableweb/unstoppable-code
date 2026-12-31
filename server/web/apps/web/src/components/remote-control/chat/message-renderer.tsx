'use client';

import { autoResumeIsMarkerOnly } from '@canopy/ui-shared/components/chat';
import { isAgentDelegationCardData } from '@canopy/protocol/delegation';
import { APP_ADVISOR_BOT_ID } from '@canopy/protocol/chat-targets';
import { isRemoteControlChatOriginMarkerKind } from '@canopy/protocol/remote-control/shell';
import { isClaudeAiCreditsFallbackErrorCode } from '@canopy/protocol/llm-gateway';
import { readCodexAccountModelAccessFailure } from '@canopy/protocol/auth-recovery';
import { readAntigravityVerification } from '@canopy/protocol/session-recovery';

import { createContext, useContext, useMemo, type ReactNode } from 'react';
import { useRouter } from 'next/navigation';
import type {
  ClaudeModPluginDetailsTarget,
  ClaudeModsChatContext,
} from '@canopy/protocol/claude-mods';
import {
  useAgentSentBotTint,
  useAgentSentReceivingContext,
  type AgentSentReceivingContext,
} from '@canopy/ui-shared';
import { isAccountProxySettingsFailure } from '@canopy/protocol/auth-recovery';
import { AccountProxyFailureNotice } from '@canopy/ui-shared/components';
import {
  agentSecretToolRowLabel,
  AgentBlockCard,
  AnsweredQuestionsBlock,
  AutoResumeMarker,
  CanopyProxyErrorSummary,
  ClaudeAiCreditsFallbackErrorNotice,
  CodexAccountModelNotice,
  AntigravityVerificationNotice,
  CollapsibleBlock as SharedCollapsibleBlock,
  CompactionInfoBlock,
  compactionHeadline,
  CopyButton,
  DeferredAccountProxySwitchPart,
  ToolCallCard,
  TurnTimer as SharedTurnTimer,
  Markdown,
  extractExitPlanModePlan,
  TRANSCRIPT_MARKDOWN_OPTIONS,
  selectInlineCodeOnDoubleClick,
  useTranscriptBlockWindow,
  UserBubble as SharedUserBubble,
  WakeTurnBoundary,
  SteeringTitle,
  hostMessagePresentation,
  readMessageAutoResume,
  SharedChatAuthorHeader,
  hasSteeringChatPart,
  splitSubagentReference,
  SubagentReferenceAttachment,
  withSoftLineBreaks,
  AskUserQuestionPreparingRow,
  askUserQuestionResultEvidence,
  getToolDisplayInfo,
  getToolDisplayFamily,
  isAppActionToolName,
  getToolRowInput,
  isAskUserQuestionToolName,
  isCodeGraphToolName,
  parseAskUserQuestionTexts,
  remoteControlAskUserQuestionRecordState,
  readToolCallResult,
  interruptedToolCallResult,
  resolveAskUserQuestionPresentation,
  type ToolCallResult,
  type MarkdownOptions,
  type RemoteControlChatToolFamily,
  TRANSCRIPT_PROSE_CLASS,
} from '@canopy/ui-shared/components';
import {
  ChatMessageMedia,
  ChatPartView,
  useChatMessageAttachmentSplit,
  ClaudeModsSkippedHostProvider,
  DeferredClaudeModsSkippedPart,
  useClaudeModsSkippedHost,
  type ClaudeModsSkippedHost,
  ChatToolResultPart,
  readChatToolResultVisual,
  ChatAssetImage,
  ManagedDelegationCard,
  TranscriptReadHostContext,
  useTranscriptProseOptions,
  type AskUserQuestionInteraction,
  AgentSentRunFrame,
  chatAgentSentRunMessage,
} from '@canopy/ui-app';
import { ClaudeLogo, DotIcon, FailedIcon } from '@canopy/ui-shared/icons';
import { LightbulbIcon } from '@canopy/ui-shared/icons/AppIcons';
import { useSharedChatAuthor } from '@/components/chat/shared-chat-author-context';
import { stripOpaqueAgentCitationMarkers } from '@canopy/ui-shared/lib';
import {
  parseCanopyProxyError,
  isCanopyProxyErrorBody,
} from '@canopy/protocol';
import { parseAgentSentInfo } from '@canopy/protocol/remote-control/shell/external-agent-sender';
import {
  readChatWatcherFired,
  type RemoteControlChatMessageAttachment,
} from '@canopy/protocol/remote-control/shell';
import {
  filterRemoteControlChatParts,
  viewToRemoteControlChatMessage,
} from '@/lib/canopy-client/remote-control-chat-validation';
import { isRecord } from '@/lib/api-utils';
import { BrandLogo } from '@/components/canopy-logo';
import { useBrandOptional } from '@/components/brand-provider';
import { useRetainedSubagentChatActions } from './retained-subagent-chat-actions';
import { pluginDetailPath } from '../plugins/plugin-browse-paths';
import type { RemoteControlChatMessageView } from '../remote-control-types';
import type { ChatWorkflowRunScope } from '@canopy/app-core';
import { ChatWorkflowStep } from '@canopy/ui-app/workflow-run';
import { FirstSteerNoteOr } from '@canopy/ui-app/onboarding-tips';

const RemoteControlChatScopeContext =
  createContext<ChatWorkflowRunScope | null>(null);
import { Notice } from '@canopy/ui-shared/primitives/Notice';

const USER_MARKDOWN_OPTIONS: MarkdownOptions = withSoftLineBreaks(
  TRANSCRIPT_MARKDOWN_OPTIONS,
);

const PROSE_CLASSES = `${TRANSCRIPT_PROSE_CLASS} prose-code:break-words prose-table:block prose-table:w-full prose-table:overflow-x-auto`;

const SUBAGENT_UNTITLED_LABEL = 'Subagent';

interface MessageRendererProps {
  outputlessAutoResume?: boolean;
  message: RemoteControlChatMessageView;
  receivingContext?: AgentSentReceivingContext;
  interaction?: AskUserQuestionInteraction | null;
  waitingDelegationIds?: readonly string[];
  turnTimerOutcomeInHeader?: boolean;
  selectedRepoId?: string;
}

export function ChatMessageRenderer({
  message,
  outputlessAutoResume,
  interaction,
  receivingContext,
  waitingDelegationIds,
  turnTimerOutcomeInHeader,
  selectedRepoId,
}: MessageRendererProps): ReactNode {
  if (message.role === 'user') {
    return (
      <UserBubble
        message={message}
        receivingContext={receivingContext}
        outputlessAutoResume={outputlessAutoResume}
      />
    );
  }
  const parts = Array.isArray(message.parts) ? message.parts : [];
  if (
    !message.content &&
    parts.length > 0 &&
    parts.every((part) => isRecord(part) && part.kind === 'voice_turn')
  ) {
    return parts.map((part, i) => (
      <PartRenderer key={i} part={part} live={false} />
    ));
  }
  return (
    <AssistantMessage
      message={message}
      interaction={interaction}
      waitingDelegationIds={waitingDelegationIds}
      turnTimerOutcomeInHeader={turnTimerOutcomeInHeader}
      selectedRepoId={selectedRepoId}
    />
  );
}

function hasModsSkippedPart(parts: readonly unknown[]): boolean {
  return parts.some(
    (part) =>
      isRecord(part) &&
      (part.kind === 'mods_skipped' || part.type === 'mods_skipped'),
  );
}

function RemoteControlModsSkippedHost({
  message,
  selectedRepoId,
  children,
}: {
  message: RemoteControlChatMessageView;
  selectedRepoId: string | undefined;
  children: ReactNode;
}): ReactNode {
  const router = useRouter();
  const outerContext = useClaudeModsSkippedHost()?.context;
  const projectId = message.workspaceLocalId;
  const worktreeId = message.worktreeLocalId;
  const chatId = message.localChatId;
  const worktreeChat = message.scope === 'worktree';
  const host = useMemo<ClaudeModsSkippedHost>(() => {
    const context: ClaudeModsChatContext | undefined =
      worktreeChat && projectId && worktreeId && chatId
        ? {
            projectId,
            worktreeId,
            chatId,
            ...(selectedRepoId ? { repoId: selectedRepoId } : {}),
          }
        : outerContext;
    return {
      ...(context ? { context } : {}),
      onOpenDetails: (details: ClaudeModPluginDetailsTarget): void => {
        router.push(
          pluginDetailPath(details.marketplaceId, details.pluginName),
        );
      },
    };
  }, [
    chatId,
    outerContext,
    projectId,
    router,
    selectedRepoId,
    worktreeChat,
    worktreeId,
  ]);
  return (
    <ClaudeModsSkippedHostProvider value={host}>
      {children}
    </ClaudeModsSkippedHostProvider>
  );
}

const NO_ATTACHMENTS: readonly RemoteControlChatMessageAttachment[] = [];

function UserBubble({
  message,
  outputlessAutoResume = false,
  receivingContext: explicitReceivingContext,
}: {
  message: RemoteControlChatMessageView;
  outputlessAutoResume?: boolean;
  receivingContext?: AgentSentReceivingContext;
}): ReactNode {
  const attachments = useChatMessageAttachmentSplit(
    message.attachments ?? NO_ATTACHMENTS,
  );
  const appName = useBrandOptional()?.displayName;
  const isSteering = hasSteeringChatPart(message.parts);
  const agentSent =
    parseAgentSentInfo(
      'agentSent' in message ? message.agentSent : undefined,
    ) ?? undefined;
  const routeReceivingContext: AgentSentReceivingContext | undefined =
    message.scope === 'app_advisor'
      ? { kind: 'bot', botId: APP_ADVISOR_BOT_ID }
      : message.workspaceLocalId !== undefined
        ? { kind: 'project', projectId: message.workspaceLocalId }
        : undefined;
  const receivingContext = useAgentSentReceivingContext(
    explicitReceivingContext ?? routeReceivingContext,
  );
  const author = useSharedChatAuthor(
    message.localChatId,
    message.clientRequestId,
    message.author,
    message.occurredAt,
  );
  const watcherFired = readChatWatcherFired({
    parts: filterRemoteControlChatParts(message.parts),
  });
  const steeringRequest = hostMessagePresentation(
    message.content,
    agentSent,
    'block',
    watcherFired,
  );
  const header = agentSent ? undefined : steeringRequest?.title ? (
    steeringRequest.title
  ) : isSteering ? (
    <FirstSteerNoteOr messageId={message.localMessageId} placement="title">
      <SteeringTitle />
    </FirstSteerNoteOr>
  ) : author ? (
    <SharedChatAuthorHeader author={author} />
  ) : undefined;
  const { reference, body: referenceBody } = agentSent
    ? { reference: null, body: message.content }
    : splitSubagentReference(message.content);
  const body = steeringRequest?.text ?? referenceBody;
  const watcher = agentSent ? undefined : watcherFired;
  const botTint = useAgentSentBotTint(agentSent);
  const autoResume = readMessageAutoResume(message);
  const automaticallySent =
    Array.isArray(message.parts) &&
    message.parts.some(
      (part: unknown) =>
        isRecord(part) &&
        part.kind === 'prompt_source' &&
        isRecord(part.data) &&
        part.data.source === 'automated',
    );
  const markerOnly = autoResumeIsMarkerOnly(autoResume, outputlessAutoResume);
  const autoResumeMarker = autoResume ? (
    <AutoResumeMarker
      messageId={message.localMessageId}
      autoResume={autoResume}
      outputless={outputlessAutoResume}
      providerName={autoResume.providerName}
      timestamp={Date.parse(message.occurredAt)}
      text={body}
      appName={appName}
      copyText={markerOnly ? body : undefined}
    />
  ) : null;
  if (markerOnly) {
    return (
      <div
        data-testid="remote-control-chat-message"
        data-role="user"
        data-chat-message-id={message.localMessageId}
      >
        {autoResumeMarker}
      </div>
    );
  }
  const bubble = (bubbleHeader: ReactNode): ReactNode => (
    <SharedUserBubble
      copyText={body}
      dataTestId="remote-control-chat-message"
      dataStatus={message.status}
      variant={
        watcher
          ? 'transcript-row'
          : (steeringRequest?.variant ??
            (botTint ? 'bot' : autoResume ? 'muted' : 'default'))
      }
      botColor={botTint}
      {...(!watcher &&
      !autoResume &&
      (bubbleHeader || (automaticallySent && !agentSent))
        ? { header: bubbleHeader ?? <span>Sent automatically</span> }
        : {})}
      {...(attachments.media.length > 0
        ? {
            media: (
              <ChatMessageMedia
                media={attachments.media}
                onMediaFailed={attachments.onMediaFailed}
                alone={body.trim() === ''}
              />
            ),
          }
        : {})}
    >
      {watcher ? (
        <div data-chat-message-id={message.localMessageId}>
          <WakeTurnBoundary
            watcher={watcher}
            followUp={body}
            timestamp={Date.parse(message.occurredAt)}
          />
        </div>
      ) : (
        <div className={PROSE_CLASSES}>
          <Markdown options={USER_MARKDOWN_OPTIONS}>{body}</Markdown>
        </div>
      )}
    </SharedUserBubble>
  );
  return (
    <>
      {autoResumeMarker}
      {reference ? (
        <SubagentReferenceAttachment title={reference.title} />
      ) : null}
      {agentSent ? (
        <AgentSentRunFrame
          message={chatAgentSentRunMessage(
            viewToRemoteControlChatMessage(message),
          )}
          agentSent={agentSent}
          receivingContext={receivingContext}
          timestamp={Date.parse(message.occurredAt)}
          steering={isSteering}
          text={body}
          bubble={bubble}
        />
      ) : (
        bubble(header)
      )}
    </>
  );
}

function AssistantMessage({
  message,
  interaction,
  waitingDelegationIds,
  turnTimerOutcomeInHeader,
  selectedRepoId,
}: {
  message: RemoteControlChatMessageView;
  interaction?: AskUserQuestionInteraction | null;
  waitingDelegationIds?: readonly string[];
  turnTimerOutcomeInHeader?: boolean;
  selectedRepoId?: string;
}): ReactNode {
  const proseOptions = useTranscriptProseOptions();
  const isStreaming =
    message.status === 'streaming' || message.status === 'pending';
  const blockWindow = useTranscriptBlockWindow(
    message.role === 'assistant' && !isStreaming ? message : undefined,
    message.content,
  );
  const isFailed = message.status === 'failed';
  const isCancelled = message.status === 'cancelled';
  const isHarnessNotice =
    message.role === 'system' &&
    message.localMessageId.includes(':harness-warning:');
  const parts = Array.isArray(message.parts) ? message.parts : [];
  const hasParts = parts.length > 0;

  if (isStreaming && !message.content && !hasParts) {
    return null;
  }

  const body = (
    <div className="min-w-0 max-w-full flex flex-col gap-1 text-s fg-primary has-[[data-testid=chat-visual-block]]:w-full has-[[data-chat-notice]]:w-full has-[[data-transcript-card]]:w-full">
      {hasParts &&
        (() => {
          const partList = (
            <RemoteControlChatScopeContext.Provider
              value={messageChatScope(message)}
            >
              <div data-testid="remote-control-chat-message-parts">
                {parts.map((part, i) => (
                  <PartRenderer
                    key={i}
                    part={part}
                    messageId={message.localMessageId}
                    live={isStreaming}
                    interaction={interaction}
                    waitingDelegationIds={waitingDelegationIds}
                    turnTimerOutcomeInHeader={turnTimerOutcomeInHeader}
                  />
                ))}
              </div>
            </RemoteControlChatScopeContext.Provider>
          );
          return hasModsSkippedPart(parts) ? (
            <RemoteControlModsSkippedHost
              message={message}
              selectedRepoId={selectedRepoId}
            >
              {partList}
            </RemoteControlModsSkippedHost>
          ) : (
            partList
          );
        })()}
      {message.content &&
        (() => {
          if (
            message.role === 'system' &&
            isAccountProxySettingsFailure(message.content)
          ) {
            return (
              <AccountProxyFailureNotice
                message={message.content.replace(/^Error:\s*/, '')}
                dataTestId="remote-control-chat-account-proxy-failure-notice"
              />
            );
          }
          const proxyError =
            message.role === 'system' ||
            message.status === 'failed' ||
            (message.role === 'assistant' &&
              isCanopyProxyErrorBody(message.content))
              ? parseCanopyProxyError(message.content)
              : null;
          if (proxyError) {
            return (
              <CanopyProxyErrorSummary
                error={proxyError}
                messageId={message.localMessageId}
                dataTestId="remote-control-canopy-proxy-error"
              />
            );
          }
          return (
            <div
              ref={blockWindow}
              className={PROSE_CLASSES}
              data-testid="remote-control-chat-message-content"
              onMouseDown={selectInlineCodeOnDoubleClick}
            >
              <Markdown
                options={proseOptions ?? TRANSCRIPT_MARKDOWN_OPTIONS}
                streaming={isStreaming}
              >
                {stripOpaqueAgentCitationMarkers(message.content)}
              </Markdown>
            </div>
          );
        })()}
      {isFailed &&
        parseCanopyProxyError(message.content ?? '')?.code !==
          'no_billing_source' && (
          <div className="flex items-center gap-1.5 py-1 text-xs fg-destructive">
            <FailedIcon />
            <span>Failed</span>
          </div>
        )}
      {isCancelled && (
        <div className="flex items-center gap-1.5 py-1 text-xs fg-secondary">
          <span>Cancelled</span>
        </div>
      )}
      {!isStreaming && !isFailed && !isHarnessNotice && message.content ? (
        <div
          className="flex items-center pt-0.5"
          data-testid="remote-control-chat-assistant-actions"
        >
          <CopyButton
            value={message.content}
            dataTestId="remote-control-chat-assistant-copy"
          />
        </div>
      ) : null}
    </div>
  );

  if (isHarnessNotice) {
    return (
      <Notice
        intent="attention"
        data-testid="remote-control-chat-system-notice"
        data-status={message.status}
        data-role={message.role}
      >
        {body}
      </Notice>
    );
  }

  return (
    <div
      className="flex min-w-0 max-w-full justify-start"
      data-testid="remote-control-chat-message"
      data-status={message.status}
      data-role={message.role}
    >
      {body}
    </div>
  );
}

const TOOL_FAMILIES: ReadonlySet<RemoteControlChatToolFamily> =
  new Set<RemoteControlChatToolFamily>([
    'read',
    'edit',
    'write',
    'plan',
    'bash',
    'grep',
    'glob',
    'todo',
    'web',
    'agent',
    'ask-user',
    'script-output',
    'skill',
    'monitor',
    'claude',
    'watcher',
    'canopy',
    'graph',
    'app-advisor',
    'pipeline-editor',
    'computer-use',
    'unknown',
  ]);

function pickToolFamily(raw: unknown): RemoteControlChatToolFamily | undefined {
  if (typeof raw !== 'string') return undefined;
  return TOOL_FAMILIES.has(raw as RemoteControlChatToolFamily)
    ? (raw as RemoteControlChatToolFamily)
    : undefined;
}

function pickAgentData(
  part: Record<string, unknown>,
): Record<string, unknown> | null {
  const data = part.data;
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    return data as Record<string, unknown>;
  }
  return null;
}

function pickAgentUsage(raw: unknown):
  | {
      inputTokens?: number;
      outputTokens?: number;
      cacheReadInputTokens?: number;
      cacheCreationInputTokens?: number;
      totalCostUsd?: number;
      durationMs?: number;
    }
  | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const result: {
    inputTokens?: number;
    outputTokens?: number;
    cacheReadInputTokens?: number;
    cacheCreationInputTokens?: number;
    totalCostUsd?: number;
    durationMs?: number;
  } = {};
  if (typeof obj.inputTokens === 'number') result.inputTokens = obj.inputTokens;
  if (typeof obj.outputTokens === 'number')
    result.outputTokens = obj.outputTokens;
  if (typeof obj.cacheReadInputTokens === 'number')
    result.cacheReadInputTokens = obj.cacheReadInputTokens;
  if (typeof obj.cacheCreationInputTokens === 'number')
    result.cacheCreationInputTokens = obj.cacheCreationInputTokens;
  if (typeof obj.totalCostUsd === 'number')
    result.totalCostUsd = obj.totalCostUsd;
  if (typeof obj.durationMs === 'number') result.durationMs = obj.durationMs;
  return Object.keys(result).length > 0 ? result : undefined;
}

function PartRenderer({
  part,
  messageId,
  live,
  interaction,
  waitingDelegationIds,
  turnTimerOutcomeInHeader,
}: {
  part: unknown;
  messageId?: string;
  live: boolean;
  interaction?: AskUserQuestionInteraction | null;
  waitingDelegationIds?: readonly string[];
  turnTimerOutcomeInHeader?: boolean;
}): ReactNode {
  const brand = useBrandOptional();
  const { onOpenSubagentChat } = useRetainedSubagentChatActions();
  const transcriptHost = useContext(TranscriptReadHostContext);
  const chatScope = useContext(RemoteControlChatScopeContext);
  const modsSkippedHost = useClaudeModsSkippedHost();
  if (!part || typeof part !== 'object') return null;
  const obj = part as Record<string, unknown>;
  const kind =
    typeof obj.type === 'string'
      ? obj.type
      : typeof obj.kind === 'string'
        ? obj.kind
        : 'block';

  if (kind === 'image') {
    const data = isRecord(obj.data) ? obj.data : obj;
    if (typeof data.assetId !== 'string') return null;
    return (
      <ChatAssetImage
        reference={{
          assetId: data.assetId,
          ...(typeof data.mediaType === 'string'
            ? { mediaType: data.mediaType }
            : {}),
          ...(typeof data.filename === 'string'
            ? { filename: data.filename }
            : {}),
        }}
      />
    );
  }

  if (kind === 'thinking') {
    return (
      <SharedCollapsibleBlock
        label="Thinking"
        content={pickPartText(obj) ?? ''}
        icon={<LightbulbIcon />}
      />
    );
  }

  if (kind === 'agent') {
    const data = pickAgentData(obj);
    if (!data) return null;
    const subagentType =
      typeof data.subagentType === 'string' ? data.subagentType : 'agent';
    const description =
      typeof data.description === 'string' ? data.description : undefined;
    const runInBackground = data.runInBackground === true;
    const prompt = typeof data.prompt === 'string' ? data.prompt : undefined;
    const result = typeof data.result === 'string' ? data.result : undefined;
    const usage = pickAgentUsage(data.usage);
    const subBlocksRaw = Array.isArray(data.subBlocks) ? data.subBlocks : [];
    const subBlocks =
      subBlocksRaw.length > 0
        ? subBlocksRaw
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
              <PartRenderer
                key={i}
                part={sub}
                live={live}
                interaction={interaction}
                waitingDelegationIds={waitingDelegationIds}
              />
            ))
        : undefined;
    if (isAgentDelegationCardData(data.delegation)) {
      const delegation = data.delegation;
      return (
        <ManagedDelegationCard
          delegation={delegation}
          runGeneration={delegation.runGeneration ?? 1}
          waitingOnParent={waitingDelegationIds?.includes(
            delegation.delegationId,
          )}
          {...(onOpenSubagentChat
            ? {
                onOpenChat: (): void =>
                  onOpenSubagentChat({
                    kind: 'managed',
                    id: delegation.delegationId,
                    title: delegation.description || SUBAGENT_UNTITLED_LABEL,
                  }),
              }
            : {})}
          hint={
            transcriptHost
              ? {
                  epoch: transcriptHost.epoch,
                  streamRevision: delegation.streamRevision,
                }
              : undefined
          }
        >
          {subBlocks}
        </ManagedDelegationCard>
      );
    }
    return (
      <AgentBlockCard
        subagentType={subagentType}
        description={description}
        runInBackground={runInBackground}
        prompt={prompt}
        result={result}
        isError={data.isError === true}
        usage={usage}
        subBlocks={subBlocks}
        dataTestId="remote-control-chat-agent-block"
      />
    );
  }

  if (kind === 'tool_use' || kind === 'tool_call') {
    const data =
      obj.data && typeof obj.data === 'object' && !Array.isArray(obj.data)
        ? (obj.data as Record<string, unknown>)
        : undefined;
    const toolName =
      typeof obj.toolName === 'string'
        ? obj.toolName
        : typeof obj.name === 'string'
          ? obj.name
          : typeof data?.toolName === 'string'
            ? data.toolName
            : typeof data?.name === 'string'
              ? data.name
              : 'tool';
    const input =
      pickPartText(obj) ?? stringifyStructuredToolInput(data ?? obj);
    const result = pickPartResult(obj);
    const toolDisplayScope = {
      trustedMcpNamespace: brand?.tools.namespace,
    };
    const family = getToolDisplayFamily(
      toolName,
      input,
      pickToolFamily(obj.toolFamily),
      toolDisplayScope,
    );
    const icon =
      brand &&
      isAppActionToolName(toolName, toolDisplayScope) &&
      !isCodeGraphToolName(toolName, toolDisplayScope) ? (
        <BrandLogo brand={brand} size={14} aria-hidden={true} />
      ) : undefined;
    const appIcon = brand ? (
      <BrandLogo brand={brand} size={14} aria-hidden={true} />
    ) : undefined;
    const { label: derivedLabel } = getToolDisplayInfo(
      toolName,
      input,
      toolDisplayScope,
    );
    const label =
      agentSecretToolRowLabel(
        toolName,
        input,
        result
          ? { text: result.content, isError: result.kind !== 'text' }
          : null,
      ) ?? derivedLabel;
    if (toolName === 'EnterPlanMode') return null;
    if (toolName === 'ExitPlanMode') {
      const plan = input ? extractExitPlanModePlan(input) : null;
      if (plan) {
        return (
          <div className={PROSE_CLASSES} data-testid="remote-control-chat-plan">
            <Markdown options={TRANSCRIPT_MARKDOWN_OPTIONS} streaming={live}>
              {plan}
            </Markdown>
          </div>
        );
      }
    }
    if (family === 'ask-user' && isAskUserQuestionToolName(toolName)) {
      const toolUseId =
        typeof obj.toolUseId === 'string'
          ? obj.toolUseId
          : typeof obj.tool_use_id === 'string'
            ? obj.tool_use_id
            : typeof data?.toolUseId === 'string'
              ? data.toolUseId
              : typeof data?.tool_use_id === 'string'
                ? data.tool_use_id
                : undefined;
      const presentation = resolveAskUserQuestionPresentation(
        askUserQuestionResultEvidence(result, input),
        remoteControlAskUserQuestionRecordState(interaction?.states ?? [], {
          toolName,
          toolUseId,
          questionTexts: parseAskUserQuestionTexts(input),
        }),
        live,
      );
      switch (presentation.kind) {
        case 'awaiting':
          return null;
        case 'preparing':
          return <AskUserQuestionPreparingRow />;
        case 'answered':
          return <AnsweredQuestionsBlock answers={presentation.answers} />;
        case 'settled':
          return (
            <ToolCallCard
              toolFamily={family}
              toolName={toolName}
              icon={icon}
              appIcon={appIcon}
              label={label}
              input={input}
              result={result}
              status={presentation.status}
              dataTestId="remote-control-chat-tool-call"
            />
          );
        case 'result':
          break;
      }
    }
    if (toolName === 'ClaudeModelChange') {
      return (
        <ToolCallCard
          toolFamily={family}
          toolName={toolName}
          icon={<ClaudeLogo width={14} height={14} />}
          appIcon={appIcon}
          label={label}
          result={result}
          dataTestId="remote-control-chat-tool-call"
        />
      );
    }
    const toolRow = (
      <ToolCallCard
        toolFamily={family}
        toolName={toolName}
        icon={icon}
        appIcon={appIcon}
        label={label}
        input={getToolRowInput(toolName, input)}
        result={result}
        dataTestId="remote-control-chat-tool-call"
      />
    );
    if (toolName === 'Workflow')
      return (
        <ChatWorkflowStep
          scope={chatScope ?? undefined}
          toolUseId={pickToolUseId(obj, data)}
          input={input}
          result={result ?? (live ? null : interruptedToolCallResult())}
          fallback={toolRow}
        />
      );
    return toolRow;
  }

  if (kind === 'tool_result') {
    const text = pickPartText(obj) ?? '';
    return (
      <ChatToolResultPart
        content={text}
        visual={readChatToolResultVisual(
          isRecord(obj.data) ? obj.data : obj,
          messageId,
        )}
      />
    );
  }

  if (kind === 'turn_timer') {
    return (
      <ChatPartView
        part={{ kind: 'turn_timer', data: obj.data }}
        live={live}
        turnTimerOutcomeInHeader={turnTimerOutcomeInHeader}
      />
    );
  }

  if (kind === 'account_switch') {
    return <DeferredAccountProxySwitchPart data={obj.data} />;
  }

  if (kind === 'voice_turn') {
    return <ChatPartView part={{ kind: 'voice_turn', data: obj.data }} />;
  }

  if (isRemoteControlChatOriginMarkerKind(kind)) {
    return <ChatPartView part={{ kind, data: obj.data }} />;
  }

  if (kind === 'mods_skipped') {
    return (
      <DeferredClaudeModsSkippedPart
        data={obj.data}
        {...(modsSkippedHost?.context !== undefined
          ? { context: modsSkippedHost.context }
          : {})}
        {...(modsSkippedHost?.onOpenDetails !== undefined
          ? { onOpenDetails: modsSkippedHost.onOpenDetails }
          : {})}
      />
    );
  }

  if (kind === 'compaction') {
    const data = isRecord(obj.data) ? obj.data : undefined;
    const occurredAt =
      typeof data?.occurredAt === 'number' ? data.occurredAt : undefined;
    if (occurredAt === undefined) return null;
    return (
      <CompactionInfoBlock
        headline={compactionHeadline(
          typeof data?.provider === 'string' ? data.provider : 'claude',
          typeof data?.interfaceMode === 'string'
            ? data.interfaceMode
            : undefined,
        )}
        timestamp={occurredAt}
        summary={typeof data?.summary === 'string' ? data.summary : undefined}
      />
    );
  }

  if (kind === 'text') {
    const data = isRecord(obj.data) ? obj.data : obj;
    const verification = isRecord(obj.data)
      ? readAntigravityVerification(obj.data.antigravityVerification)
      : undefined;
    if (verification) {
      return <AntigravityVerificationNotice verification={verification} />;
    }
    if (isClaudeAiCreditsFallbackErrorCode(data.errorCode)) {
      return <ClaudeAiCreditsFallbackErrorNotice />;
    }
    const modelAccessFailure = readCodexAccountModelAccessFailure(
      data.modelAccessFailure,
    );
    if (modelAccessFailure) {
      return (
        <CodexAccountModelNotice
          failure={modelAccessFailure}
          dataTestId="remote-control-chat-codex-account-model-notice"
        />
      );
    }
    const text = pickPartText(obj) ?? '';
    return (
      <div className={PROSE_CLASSES}>
        <Markdown options={TRANSCRIPT_MARKDOWN_OPTIONS} streaming={live}>
          {stripOpaqueAgentCitationMarkers(text)}
        </Markdown>
      </div>
    );
  }

  const text = pickPartText(obj);
  if (!text) return null;
  return (
    <SharedCollapsibleBlock label={kind} content={text} icon={<DotIcon />} />
  );
}

export function pickPartText(part: Record<string, unknown>): string | null {
  for (const key of [
    'text',
    'content',
    'message',
    'summary',
    'input',
    'output',
  ]) {
    const value = part[key];
    if (typeof value === 'string' && value.length > 0) return value;
  }
  const data = part.data;
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    return pickPartText(data as Record<string, unknown>);
  }
  return null;
}

function stringifyStructuredToolInput(
  data: Record<string, unknown> | undefined,
): string {
  const raw = data?.['input'];
  if (typeof raw === 'string') return raw;
  if (raw === undefined || raw === null) return '';
  try {
    return JSON.stringify(raw);
  } catch {
    return '';
  }
}

function pickToolUseId(
  part: Record<string, unknown>,
  data: Record<string, unknown> | undefined,
): string | undefined {
  for (const value of [
    part.toolUseId,
    part.tool_use_id,
    data?.toolUseId,
    data?.tool_use_id,
  ])
    if (typeof value === 'string') return value;
  return undefined;
}

function messageChatScope(
  message: RemoteControlChatMessageView,
): ChatWorkflowRunScope | null {
  const workspaceId = message.workspaceLocalId;
  const worktreeId = message.worktreeLocalId;
  return workspaceId && worktreeId && message.localChatId
    ? { workspaceId, worktreeId, chatId: message.localChatId }
    : null;
}

function pickPartResult(part: Record<string, unknown>): ToolCallResult | null {
  const source =
    part['result'] ?? (isRecord(part.data) ? part.data['result'] : undefined);
  return readToolCallResult(source);
}

interface TurnTimerProps {
  isStreaming: boolean;
}

export function TurnTimer({ isStreaming }: TurnTimerProps): ReactNode {
  return <SharedTurnTimer isStreaming={isStreaming} />;
}
