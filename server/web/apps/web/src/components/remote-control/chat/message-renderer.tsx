'use client';

import { autoResumeIsMarkerOnly } from '@canopy/ui-shared/components/chat';
import { CodeBlock } from '@canopy/ui-shared/primitives/CodeBlock';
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
  AgentSentTitle,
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
  ToolCallResultSection,
  TurnTimer as SharedTurnTimer,
  Markdown,
  extractExitPlanModePlan,
  TRANSCRIPT_MARKDOWN_OPTIONS,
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
  askUserQuestionCount,
  AskUserQuestionPreparingRow,
  askUserQuestionResultEvidence,
  askUserQuestionRowLabel,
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
import { filterRemoteControlChatParts } from '@/lib/canopy-client/remote-control-chat-validation';
import { isRecord } from '@/lib/api-utils';
import { BrandLogo } from '@/components/canopy-logo';
import { useBrandOptional } from '@/components/brand-provider';
import { useRetainedSubagentChatActions } from './retained-subagent-chat-actions';
import { pluginDetailPath } from '../plugins/plugin-browse-paths';
import type { RemoteControlChatMessageView } from '../remote-control-types';
import type { ChatWorkflowRunScope } from '@canopy/app-core';
import { ChatWorkflowStep } from '@canopy/ui-app/workflow-run';

/** The chat a message's parts belong to, for reads by the chat's ids. */
const RemoteControlChatScopeContext =
  createContext<ChatWorkflowRunScope | null>(null);
import { Notice } from '@canopy/ui-shared/primitives/Notice';

/**
 * User bubbles keep the newlines the person typed (CAN-2811); agent prose
 * stays on the transcript options' default soft-break handling.
 */
const USER_MARKDOWN_OPTIONS: MarkdownOptions = withSoftLineBreaks(
  TRANSCRIPT_MARKDOWN_OPTIONS,
);

/**
 * Transcript prose.
 *
 * THE THREE OVERFLOW GUARDS AT THE END ARE LOAD-BEARING AT PHONE WIDTH, and
 * they are easy to lose because nothing fails visibly on a desktop viewport.
 * The transcript's scroll container is `overflow-x-hidden`, so anything wider
 * than the column is CLIPPED rather than scrolled — and a
 * `scrollWidth <= clientWidth` assertion on that container passes trivially
 * while content is being cut. The block elements have to bound themselves:
 *
 * - `break-words` plus `prose-code:break-words` for a long unbroken token. The
 *   container rule does not reach inline `<code>`, which is exactly where a
 *   URL, a hash, or a file path shows up in an answer.
 * - `prose-pre:overflow-x-auto` so a wide code block scrolls in place instead
 *   of being clipped at 390px.
 * - `prose-table:block prose-table:w-full prose-table:overflow-x-auto` for the
 *   same reason. `display: block` is what makes a table scrollable at all: a
 *   `table` box sizes to its content and ignores `overflow-x` on itself, so
 *   without this a three-column table is silently truncated mid-column.
 */
const PROSE_CLASSES = `${TRANSCRIPT_PROSE_CLASS} prose-code:break-words prose-table:block prose-table:w-full prose-table:overflow-x-auto`;

// Keep the retained renderer free of a feature-package import for one fallback
// label; non-Portal consumers otherwise preserve their existing bundle.
const SUBAGENT_UNTITLED_LABEL = 'Subagent';

interface MessageRendererProps {
  outputlessAutoResume?: boolean;
  message: RemoteControlChatMessageView;
  /** Trusted receiving identity override for independently rendered transcripts. */
  receivingContext?: AgentSentReceivingContext;
  /**
   * Optional interactive AskUserQuestion surface (projected states +
   * answer/dismiss callbacks). When provided, ask-user tool blocks render the
   * interactive card / read-only answer bubbles instead of raw tool JSON.
   * Absent (e.g. historical shared-run rendering) keeps the generic fallback.
   */
  interaction?: AskUserQuestionInteraction | null;
  /** Delegations whose internal request is queued for this parent chat. */
  waitingDelegationIds?: readonly string[];
  /**
   * The chat's selected repository in a multi-repository worktree, from its
   * chat summary. Skipped-Mod notices send it so the desktop finds the
   * chat's skills folder.
   */
  selectedRepoId?: string;
}

/**
 * Renders a single chat message — either as a UserBubble (full-width
 * primary-tinted box) or as an assistant message (left-aligned prose +
 * collapsible part blocks). Mirrors canopy's UserBubble + ChatMessageItem
 * + ChatBlockRenderer layout.
 */
export function ChatMessageRenderer({
  message,
  outputlessAutoResume,
  interaction,
  receivingContext,
  waitingDelegationIds,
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
  // A saved voice mode turn (CAN-8468) lays itself out, as in the shared
  // ChatMessageView: the person's bubble spans the column.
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

/**
 * The skipped-Mod notices' wiring for one paired-desktop message: the chat
 * it belongs to and the Portal plugin page for "Open details". Mounted only
 * around a message that carries such a notice.
 */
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
  // A standalone chat's view supplies its cowork project and work entry.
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

/** A stable empty list, so a message without attachments resolves nothing. */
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
  // Every attachment is a tile in the bubble: images and videos with a
  // picture to show as themselves, the rest by type and name. Paired-desktop
  // attachments are local files on the desktop, so without a host
  // interaction their images are display-only file tiles and their videos
  // tiles under the play mark.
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
  // A delegate's steering request arrives as a hidden instruction block;
  // show its readable part under its title. A fired watcher's title needs the
  // host's marker; an instruction block in the text only loses the block.
  // Another agent controls its message text, so text-derived presentation
  // never applies to it: its trusted sender title always shows. A managed
  // delegate's recorded steering request still shows its readable part.
  const watcherFired = readChatWatcherFired({
    parts: filterRemoteControlChatParts(message.parts),
  });
  const steeringRequest = hostMessagePresentation(
    message.content,
    agentSent,
    'block',
    watcherFired,
  );
  const header = agentSent ? (
    <AgentSentTitle
      agentSent={agentSent}
      receivingContext={receivingContext}
      steering={isSteering}
    />
  ) : steeringRequest?.title ? (
    steeringRequest.title
  ) : isSteering ? (
    <SteeringTitle />
  ) : author ? (
    <SharedChatAuthorHeader author={author} />
  ) : undefined;
  // A message sent from a subagent chat names that subagent; show it as a
  // chip, as the shared message view does, and keep only the body to copy.
  const { reference, body: referenceBody } = agentSent
    ? { reference: null, body: message.content }
    : splitSubagentReference(message.content);
  const body = steeringRequest?.text ?? referenceBody;
  const watcher = agentSent ? undefined : watcherFired;
  const botTint = useAgentSentBotTint(agentSent);
  // Only trusted relay provenance marks a resume, never the prompt's text.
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
  return (
    <>
      {autoResumeMarker}
      {reference ? (
        <SubagentReferenceAttachment title={reference.title} />
      ) : null}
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
        {...(!watcher && !autoResume && (header || automaticallySent)
          ? { header: header ?? <span>Sent automatically</span> }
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
    </>
  );
}

function AssistantMessage({
  message,
  interaction,
  waitingDelegationIds,
  selectedRepoId,
}: {
  message: RemoteControlChatMessageView;
  interaction?: AskUserQuestionInteraction | null;
  waitingDelegationIds?: readonly string[];
  selectedRepoId?: string;
}): ReactNode {
  const proseOptions = useTranscriptProseOptions();
  const isStreaming =
    message.status === 'streaming' || message.status === 'pending';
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
    /* A visual takes the message width, as in the shared ChatMessageView. */
    <div className="min-w-0 max-w-full flex flex-col gap-1 text-s fg-primary has-[[data-testid=chat-visual-block]]:w-full has-[[data-chat-notice]]:w-full">
      {/* Parts render ABOVE the text. Live events merge a provider
            message's thinking/tool blocks (earlier events) and its final
            text (last event) into one row; the desktop transcript shows
            thinking and tool calls before the response, so the web must
            too — content-first rendered the final answer above its own
            thinking block. */}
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
        // A structured AI Credits proxy failure must never render as raw
        // JSON: `AI_CREDITS_PROXY_ERROR_MARKER` is a wire signal, not
        // user-visible copy, and a shared run replays the same transcript the
        // desktop replaces with `CanopyProxyErrorNotice`.
        //
        // This has to hang off `content`, NOT off a `kind: 'text'` part.
        // `RemoteControlChatPart.kind` has no `'text'` member — both projectors join
        // text blocks into `message.text`, which both web consumers map to
        // `content` — so a guard in `PartRenderer` would never run.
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
          // Include standalone assistant wire bodies, matching the desktop's
          // `isSystemMessage` gate: an assistant answer that merely QUOTES
          // the marker must not have its whole response replaced by a notice.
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
              className={PROSE_CLASSES}
              data-testid="remote-control-chat-message-content"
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
      {/*
          ALWAYS VISIBLE, NOT HOVER-REVEALED, and that is the whole point.

          Every turn action on this surface used to be hover-only or absent:
          the user bubble's copy/revert cluster is `opacity-0
          group-hover:opacity-100`, and the assistant half rendered no action
          row at all. On a phone there is no hover, so there was no way to copy
          either side of the conversation. Every competitor ships a persistent
          action row under the assistant turn.

          COPY ONLY, deliberately. The portal has no retry or regenerate
          command today, so a button for one would be chrome that cannot act;
          adding the command is out of scope here.

          Suppressed while the turn is still arriving, and on the failure and
          harness-notice paths: copying half a streaming answer is not a
          feature, and the notices carry no user content worth taking.
        */}
      {!isStreaming && !isFailed && !isHarnessNotice && message.content ? (
        <div
          className="flex items-center pt-0.5"
          data-testid="remote-control-chat-assistant-actions"
        >
          <CopyButton
            value={message.content}
            dataTestId="remote-control-chat-assistant-copy"
            // The shared Button extends its own hit area to the 44px touch
            // floor on coarse pointers, so no geometry is set here.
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
}: {
  part: unknown;
  messageId?: string;
  /**
   * Whether the owning message is still streaming. Drives the pending
   * spinner: a settled (historical) message — e.g. anything in the shared-run
   * viewer — never animates a "working" indicator, even for tool calls whose
   * result wasn't paired into the transcript.
   */
  live: boolean;
  /** Optional interactive AskUserQuestion surface (threaded to sub-blocks). */
  interaction?: AskUserQuestionInteraction | null;
  /** Delegations whose internal request is queued for this parent chat. */
  waitingDelegationIds?: readonly string[];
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
    // `subBlocks` for the agent variant: recursively render nested parts via
    // this same `PartRenderer`. The slot is a ReactNode (not a fn) so the
    // shared card stays renderer-free.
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
    // Prefer an explicit transport-provided family; otherwise derive one
    // from the raw tool name so the icon dispatch lights up the right
    // chrome regardless of whether the projection layer included a
    // toolFamily hint.
    const family = getToolDisplayFamily(
      toolName,
      input,
      pickToolFamily(obj.toolFamily),
      toolDisplayScope,
    );
    // Code-graph tools keep their dedicated GraphIcon (dispatched from the
    // `graph` tool family) instead of folding into the branded app logo.
    const icon =
      brand &&
      isAppActionToolName(toolName, toolDisplayScope) &&
      !isCodeGraphToolName(toolName, toolDisplayScope) ? (
        <BrandLogo brand={brand} size={14} aria-hidden={true} />
      ) : undefined;
    const appIcon = brand ? (
      <BrandLogo brand={brand} size={14} aria-hidden={true} />
    ) : undefined;
    // Use the same desktop rich-label helper so "Read package.json" and
    // similar inline filename/command chunks render identically on web.
    const { label: derivedLabel } = getToolDisplayInfo(
      toolName,
      input,
      toolDisplayScope,
    );
    // The agent secret tools read their result: "Provided 3 of 4", a
    // command's exit and redactions, or "0600 · git-excluded".
    const label =
      agentSecretToolRowLabel(
        toolName,
        input,
        result
          ? { text: result.content, isError: result.kind !== 'text' }
          : null,
      ) ?? derivedLabel;
    // Plan mode (CAN-3019). Canopy answers `ExitPlanMode` with `behavior:
    // 'deny'` on purpose so the plan routes into its own review UI, so the
    // transcript must render the plan and drop the result entirely — exactly
    // what desktop's `ChatBlockRenderer` does. Without this the turn reads as a
    // rejected tool call and the user is told they refused a plan they wrote.
    //
    // The body may already end in a `[truncated N chars]` marker: the portal
    // wire caps tool input at 4,000 characters. Render what arrived; the Plans
    // card beside the transcript holds the full text.
    if (toolName === 'EnterPlanMode') return null;
    if (toolName === 'ExitPlanMode') {
      const plan = input ? extractExitPlanModePlan(input) : null;
      // Unlike desktop (which returns null), fall through to the tool card when
      // the input carries no plan: on web an unreadable plan block beats a
      // silently missing turn, and the card no longer implies a rejection now
      // that the tool resolves to the `plan` family.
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
    // All ask-user rows share result precedence. Hosts with a projection
    // additionally render pending prompts and restored answers.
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
      // The portal transcript may project the tool_use and tool_result as
      // separate messages, so a part without an embedded `result` can still
      // be answered; the shared resolver (mirrors ChatPartView) settles it
      // from the projection.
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
          // The composer asks a pending question (CAN-5652), so the
          // transcript keeps no question card while it waits.
          return null;
        case 'preparing':
          return <AskUserQuestionPreparingRow />;
        case 'answered':
          return (
            <>
              <ToolCallCard
                toolFamily={family}
                toolName={toolName}
                icon={icon}
                appIcon={appIcon}
                label={askUserQuestionRowLabel({
                  count: askUserQuestionCount(input),
                  answers: presentation.answers,
                })}
                input={input}
                result={result}
                // Set when `result` is null; without it the card would infer
                // `pending` and spin next to an answered question.
                status={presentation.status}
                dataTestId="remote-control-chat-tool-call"
              />
              <AnsweredQuestionsBlock answers={presentation.answers} />
            </>
          );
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
          // Errors and other results use the generic tool row below.
          break;
      }
    }
    // WebFetch carries its prompt inside the JSON-serialized input. Mirror
    // the desktop ToolCallBlock so the expanded panel shows a labeled
    // "Prompt" section instead of the raw JSON. Falls back to the default
    // input/result rendering for every other tool.
    if (toolName === 'WebFetch') {
      const prompt = extractWebFetchPrompt(input);
      return (
        <ToolCallCard
          toolFamily={family}
          toolName={toolName}
          icon={icon}
          appIcon={appIcon}
          label={label}
          result={result}
          dataTestId="remote-control-chat-tool-call"
          expandedSlot={
            <>
              <div className="px-2.5 py-1 text-3xs font-medium fg-secondary">
                Prompt
              </div>
              <CodeBlock
                variant="row"
                size="xs"
                wrap="all"
                tone="secondary"
                replay="inherit"
                className="max-h-50"
              >
                {prompt}
              </CodeBlock>
              {result && <ToolCallResultSection result={result} />}
            </>
          }
        />
      );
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
    // A Workflow step shows the desktop's workflow card where the computer
    // serves its run (CAN-9286), and this row anywhere else.
    if (toolName === 'Workflow')
      return (
        <ChatWorkflowStep
          scope={chatScope ?? undefined}
          toolUseId={pickToolUseId(obj, data)}
          input={input}
          // A settled message's step with no result was interrupted.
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
    // Shared timer projection keeps legacy Portal and shared transcripts on
    // the same outcome, pause, duration and reveal rules.
    return (
      <ChatPartView part={{ kind: 'turn_timer', data: obj.data }} live={live} />
    );
  }

  if (kind === 'account_switch') {
    return <DeferredAccountProxySwitchPart data={obj.data} />;
  }

  if (kind === 'voice_turn') {
    // A saved voice mode turn (CAN-8468), drawn by the shared part view.
    return <ChatPartView part={{ kind: 'voice_turn', data: obj.data }} />;
  }

  if (isRemoteControlChatOriginMarkerKind(kind)) {
    // An origin or change marker (CAN-9201), drawn by the shared part view.
    return <ChatPartView part={{ kind, data: obj.data }} />;
  }

  if (kind === 'mods_skipped') {
    // Paired-desktop chats only; loaded on demand like the account line.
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
        // The projection carries who compacted; a part without a provider is
        // a cloud chat on the Claude harness. Same rule as the desktop and
        // the shared transcript (`compactionHeadline`).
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
    // A Codex turn the ChatGPT account was refused for its model (CAN-4716).
    // Read-only here: this renderer has no paired chat to switch and resend.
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

  // Generic fallback for unknown part types — show as a small collapsible.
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

/**
 * A tool part's `input` as a JSON string when the projector left it structured.
 *
 * `pickPartText` only returns string fields, so an object-shaped `input` — what
 * `persisted-chat-projection` emits for every shared run and memory-explorer
 * transcript — reads as absent. Mirrors `ChatPartView.readToolInput`. Returns
 * `''` when there is nothing structured to stringify.
 */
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

/**
 * Pull the human-readable `prompt` field out of a `WebFetch` tool's
 * JSON-serialized input string. Returns the raw input unchanged when the
 * payload is not parseable JSON or does not carry a string `prompt`.
 * Mirrors the desktop `ToolCallBlock` parser so both surfaces show the
 * same "Prompt" panel rather than the raw stringified arguments.
 */
function extractWebFetchPrompt(input: string): string {
  try {
    const parsed: unknown = JSON.parse(input);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const obj = parsed as Record<string, unknown>;
      if (typeof obj.prompt === 'string') {
        return obj.prompt;
      }
    }
  } catch {
    // ignore parse failure; fall back to raw input
  }
  return input;
}

/** A tool part's `toolUseId`, on the part or in its data. */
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

/** The chat a message belongs to, when the message names all its ids. */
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
  // The projector folds tool_result blocks into their paired tool_use part
  // (data.result carries { output, isError }, including serialized results).
  // Also tolerate the legacy/shallow
  // shape where result lives directly on the part.
  const source =
    part['result'] ?? (isRecord(part.data) ? part.data['result'] : undefined);
  return readToolCallResult(source);
}

interface TurnTimerProps {
  isStreaming: boolean;
}

/**
 * Lightweight inline timer-style indicator while a turn is in flight.
 * Wraps the shared `TurnTimer` and supplies the web portal's animated
 * spinner.
 */
export function TurnTimer({ isStreaming }: TurnTimerProps): ReactNode {
  return <SharedTurnTimer isStreaming={isStreaming} />;
}
