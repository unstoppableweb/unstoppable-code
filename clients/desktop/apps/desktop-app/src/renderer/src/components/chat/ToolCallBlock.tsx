import { TranscriptSearchRevealContext } from './transcript-search-reveal';
import { useContext, memo, useMemo, type JSX, type ReactNode } from 'react';
import {
  DeferredToolOutput,
  ChatVisualSourceButton,
  type ToolOutputIdentity,
  type ChatVisualOwner,
} from '@canopy/ui-app';
import { useServedFullOutputRef } from './use-served-full-output-ref';
import { SHOW_VISUAL_TOOL_ALIASES } from '@/lib/canopy-tool-aliases';
import {
  agentSecretToolRowLabel,
  getToolRowInput,
  ToolCallBody,
  ToolCallCard,
  interruptedToolCallResult,
  toolCallResultFrom,
  type ToolCallStatus,
} from '@canopy/ui-shared/components';
import { BrandLogo } from '@/components/BrandLogo';
import { brand } from '@/lib/brand';
import type { ToolResult } from './types';
import {
  getToolDisplayInfo,
  getSendMessageDisplayInfo,
  getToolFamilyFromName,
  isAppActionToolName,
  isCodeGraphToolName,
} from './ToolDisplayInfo';
import { AuthRecoveryCard } from './AuthRecoveryCard';
import { readToolAuthRecoveryFailures } from './tool-auth-recovery';
import { BotProposalToolCard } from './BotProposalToolCard';
import { BotDecisionToolLine } from './BotDecisionToolLine';
import { BotWorkToolLine } from './BotWorkToolLine';
import { useDesktopBotWorkEnabled } from '@/components/bots/DesktopBotWork';
import { BotApprovalRowLine } from './BotApprovalRowLine';
import { useBotApprovalRowsEnabled } from './bot-approval-rows';
import { readBotApprovalRefusal } from '@canopy/desktop-shared/lib/bot-approvals';
import { useBotApprovalAnchoredRow } from '@/lib/bots/bot-approval-rows';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import { readBotDecisionToolCall } from '@canopy/desktop-shared/lib/bot-decisions';
import { useFeatureFlagsStore } from '@/stores/featureFlagsStore';
import { RoutineChangeToolLine } from './RoutineChangeToolLine';
import {
  readBotProposalToolCall,
  readBotWorkToolCall,
  readRoutineChangeToolCall,
} from '@canopy/ui-shared/components/bots';
import { BOTS_EXPERIMENT_ID } from '@canopy/protocol/experiments';
import { useLabsExperimentEnabled } from '@/stores/labsExperimentsStore';
import { WorkStartToolCard } from './WorkStartToolCard';
import {
  foldedWorkCard,
  readWorkCardStart,
  WorkCardFoldContext,
} from './work-card-stack';

/**
 * Desktop wrapper that composes the shared `ToolCallCard` primitive. The
 * shared card owns the visual chrome (icon dispatch, expand/collapse, the
 * opened input and output), while this wrapper supplies the desktop's rich
 * label from `getToolDisplayInfo` and, for a large result, the full-output
 * viewer in the output box's place.
 */
export const ToolCallBlock = memo(function ToolCallBlock({
  toolName,
  originChatTabId,
  originMessageId,
  input,
  result,
  resolvedRecipient,
  isCodeReviewChat,
  toolUseId,
  turnSettled = false,
  label,
  status,
}: {
  toolName: string;
  originChatTabId?: string;
  originMessageId?: string;
  input: string;
  result?: ToolResult & { readonly outputIdentity?: ToolOutputIdentity };
  resolvedRecipient?: string;
  /** True inside a Code Review sidecar chat — lets the shared plan/review
   * comment tools (see `ToolDisplayScope`) pick up the code-flavored icon
   * even for `RespondToComment`, whose raw name is identical in Plan
   * Explore chats. */
  isCodeReviewChat?: boolean;
  /** The step's identity; a turn summary lands on its row by this id. */
  toolUseId?: string;
  /**
   * True only when the owning turn is authoritatively settled. A call with
   * no result then renders interrupted instead of a spinner. Inactivity or a
   * disconnected stream alone never sets this.
   */
  turnSettled?: boolean;
  /** Replaces the row label derived from the tool name and input. */
  label?: ReactNode;
  /**
   * Explicit row status. Without one the card infers it from `result`, so a
   * settled row that has no result must pass one to avoid a pending spinner.
   */
  status?: ToolCallStatus;
}): JSX.Element | null {
  const forceExpanded = useContext(TranscriptSearchRevealContext);
  const fullOutputRef = useServedFullOutputRef(result?.fullOutputRef);
  const botsEnabled = useLabsExperimentEnabled(BOTS_EXPERIMENT_ID);
  const botModesEnabled = useFeatureFlagsStore((flags) =>
    flags.isEnabled(CLIENT_FEATURE_FLAGS.canopyDesktopBotModes.key),
  );
  // A Bot's recorded decision (CAN-10156) shows as a Decided row; a failed
  // or garbled call stays an ordinary tool row. `useBotDecisionRows` keeps
  // the same calls on their own row when the turn folds.
  const decision = useMemo(
    () =>
      botModesEnabled ? readBotDecisionToolCall(toolName, input, result) : null,
    [botModesEnabled, input, result, toolName],
  );
  // A Bot's work call: TrackWork as a quiet "Tracking" or "Updated" line, a
  // granted Suggest as "Suggestion", and ListWork or a refused Suggest as
  // nothing. A failed or garbled call stays an ordinary tool row;
  // `useBotWorkRows` keeps the lines on their own row when the turn folds.
  const botWorkEnabled = useDesktopBotWorkEnabled();
  const workCall = useMemo(
    () =>
      botWorkEnabled
        ? readBotWorkToolCall(toolName, result, brand.tools.namespace)
        : null,
    [botWorkEnabled, result, toolName],
  );
  // A call the Bot's mode held for the person (CAN-10159) shows its
  // "Waiting for you" row in its place: only on the first loaded call for
  // that approval, and only once the chat's rows have it.
  const approvalRowsEnabled = useBotApprovalRowsEnabled();
  const approvalId = useMemo(
    () =>
      approvalRowsEnabled ? readBotApprovalRefusal(toolName, result) : null,
    [approvalRowsEnabled, result, toolName],
  );
  const approvalView = useBotApprovalAnchoredRow(
    approvalId === null ? undefined : originChatTabId,
    approvalId,
    toolUseId,
  );
  // Work a Bot started (a Task, chat, worktree or workflow run) shows as an
  // inline work card in place of the tool row.
  // In a turn, a later call for a task that already has a card folds into
  // that card (CAN-10391): it shows as a tool row, and the first card shows
  // what it added.
  const workCardFolds = useContext(WorkCardFoldContext);
  const workStart = useMemo(
    () =>
      foldedWorkCard(
        toolUseId,
        readWorkCardStart(toolName, input, result, botsEnabled),
        workCardFolds,
      ),
    [botsEnabled, toolName, input, result, toolUseId, workCardFolds],
  );
  // Clean rows stay colorless, including their opened output.

  const toolDisplayScope = {
    isCodeReview: isCodeReviewChat,
    trustedMcpNamespace: brand.tools.namespace,
  };
  const visualOwner = useMemo((): ChatVisualOwner | null => {
    if (
      !SHOW_VISUAL_TOOL_ALIASES.includes(toolName) ||
      !result ||
      result.isError ||
      !result.visualRef ||
      !result.messageId ||
      !result.toolUseId
    ) {
      return null;
    }
    return {
      messageId: result.messageId,
      toolUseId: result.toolUseId,
      reference: result.visualRef,
    };
  }, [result, toolName]);
  const { icon, label: derivedLabel } =
    toolName === 'SendMessage'
      ? getSendMessageDisplayInfo(input, resolvedRecipient)
      : getToolDisplayInfo(
          toolName,
          // A visual row names the title its promoted reference owns, through
          // the same shared renderer the Portal uses.
          visualOwner
            ? JSON.stringify({ title: visualOwner.reference.title })
            : input,
          toolDisplayScope,
        );
  // The agent secret tools read their result: "Provided 3 of 4", a
  // command's exit and redactions, or "0600 · kept out of git".
  const displayLabel =
    label ??
    agentSecretToolRowLabel(
      toolName,
      input,
      result ? { text: result.output, isError: result.isError } : null,
    ) ??
    derivedLabel;
  const family = getToolFamilyFromName(toolName, toolDisplayScope, input);
  // Code-graph tools keep their dedicated GraphIcon (from `getToolDisplayInfo`)
  // rather than folding into the neutral branded app logo like other
  // app-action tools.
  const displayIcon =
    isAppActionToolName(toolName, toolDisplayScope) &&
    !isCodeGraphToolName(toolName, toolDisplayScope) ? (
      <BrandLogo size={16} aria-hidden />
    ) : (
      icon
    );
  const appIcon = <BrandLogo size={16} aria-hidden />;

  const toolResult = result
    ? toolCallResultFrom({
        output: result.output,
        isError: result.isError,
        ...(result.interruption ? { interruption: result.interruption } : {}),
      })
    : turnSettled
      ? // The owning turn settled with no result recorded for this call.
        interruptedToolCallResult()
      : null;
  const authRecoveryFailures = readToolAuthRecoveryFailures(toolName, result);
  const botProposalId = readBotProposalToolCall(
    toolName,
    input,
    result,
    brand.tools.namespace,
  );
  const routineChange = readRoutineChangeToolCall(
    toolName,
    input,
    result,
    brand.tools.namespace,
  );
  const botProposalCard = botProposalId ? (
    <BotProposalToolCard proposalId={botProposalId} chatId={originChatTabId} />
  ) : routineChange ? (
    <RoutineChangeToolLine call={routineChange} chatId={originChatTabId} />
  ) : null;

  const displayInput = getToolRowInput(toolName, input);

  if (workStart !== null) {
    return <WorkStartToolCard work={workStart} toolUseId={toolUseId} />;
  }
  if (approvalView !== null && originChatTabId !== undefined) {
    return <BotApprovalRowLine chatId={originChatTabId} view={approvalView} />;
  }
  if (workCall !== null) {
    if (
      workCall.kind === 'list' ||
      (workCall.kind === 'suggest' && !workCall.granted)
    )
      return null;
    return (
      <BotWorkToolLine
        call={workCall}
        toolUseId={toolUseId}
        chatId={originChatTabId}
      />
    );
  }
  if (decision !== null && toolUseId !== undefined) {
    return (
      <BotDecisionToolLine
        decision={decision}
        toolUseId={toolUseId}
        chatId={originChatTabId}
      />
    );
  }

  const outputIdentity: ToolOutputIdentity | undefined =
    result?.outputIdentity ??
    (fullOutputRef && result?.messageId && result.toolUseId
      ? {
          kind: 'reference',
          reference: fullOutputRef,
          messageId: result.messageId,
          toolUseId: result.toolUseId,
        }
      : undefined);
  const authRecoveryCard =
    authRecoveryFailures.length > 0 ? (
      <AuthRecoveryCard
        failures={authRecoveryFailures}
        originChatTabId={originChatTabId}
        sourceMessageId={result?.messageId ?? originMessageId}
      />
    ) : null;
  if (result && toolResult && outputIdentity) {
    // A large result: the same opened body, with the full-output viewer in
    // the output box's place.
    return (
      <>
        <ToolCallCard
          forceExpanded={forceExpanded}
          dataTestId="chat-tool-call"
          toolUseId={toolUseId}
          toolFamily={family}
          toolName={toolName}
          icon={displayIcon}
          appIcon={appIcon}
          label={displayLabel}
          status={status}
          result={toolResult}
          expandedSlot={
            <ToolCallBody
              toolName={toolName}
              input={displayInput}
              result={toolResult}
              output={
                <DeferredToolOutput
                  identity={outputIdentity}
                  preview={toolResult.content}
                  isError={result.isError}
                />
              }
            />
          }
        />
        {authRecoveryCard}
        {botProposalCard}
      </>
    );
  }

  if (toolName === 'ClaudeModelChange') {
    return (
      <ToolCallCard
        forceExpanded={forceExpanded}
        dataTestId="chat-tool-call"
        toolUseId={toolUseId}
        toolFamily={family}
        toolName={toolName}
        icon={displayIcon}
        appIcon={appIcon}
        label={displayLabel}
        status={status}
        result={toolResult}
      />
    );
  }

  return (
    <>
      <ToolCallCard
        forceExpanded={forceExpanded}
        dataTestId="chat-tool-call"
        toolUseId={toolUseId}
        toolFamily={family}
        toolName={toolName}
        icon={displayIcon}
        appIcon={appIcon}
        label={displayLabel}
        status={status}
        input={displayInput}
        result={toolResult}
        // A visual row offers its source in place of the raw input.
        expandedAction={
          visualOwner ? (
            <ChatVisualSourceButton owner={visualOwner} />
          ) : undefined
        }
      />
      {authRecoveryCard}
      {botProposalCard}
    </>
  );
});
