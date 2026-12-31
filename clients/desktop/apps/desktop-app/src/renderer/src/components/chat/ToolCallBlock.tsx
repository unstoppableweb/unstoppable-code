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
import { BotDecisionChatCard } from './BotDecisionChatCard';
import { BotDecisionToolLine } from './BotDecisionToolLine';
import { BotWorkToolLine } from './BotWorkToolLine';
import { useDesktopBotWorkEnabled } from '@/lib/bots/bot-work-enabled';
import { BotApprovalRowLine } from './BotApprovalRowLine';
import { useBotApprovalRowsEnabled } from './bot-approval-rows';
import { readBotApprovalRefusal } from '@canopy/desktop-shared/lib/bot-approvals';
import { useBotApprovalAnchoredRow } from '@/lib/bots/bot-approval-rows';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import { readBotDecisionToolCall } from '@canopy/desktop-shared/lib/bot-decisions';
import { useFeatureFlagsStore } from '@/stores/featureFlagsStore';
import { RoutineChangeToolLine } from './RoutineChangeToolLine';
import {
  readBotDecisionOpenToolCall,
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
  isCodeReviewChat?: boolean;
  toolUseId?: string;
  turnSettled?: boolean;
  label?: ReactNode;
  status?: ToolCallStatus;
}): JSX.Element | null {
  const forceExpanded = useContext(TranscriptSearchRevealContext);
  const fullOutputRef = useServedFullOutputRef(result?.fullOutputRef);
  const botsEnabled = useLabsExperimentEnabled(BOTS_EXPERIMENT_ID);
  const botModesEnabled = useFeatureFlagsStore((flags) =>
    flags.isEnabled(CLIENT_FEATURE_FLAGS.canopyDesktopBotModes.key),
  );
  const botDecisionsEnabled = useFeatureFlagsStore((flags) =>
    flags.isEnabled(CLIENT_FEATURE_FLAGS.canopyDesktopBotDecisions.key),
  );
  const decision = useMemo(
    () =>
      botModesEnabled ? readBotDecisionToolCall(toolName, input, result) : null,
    [botModesEnabled, input, result, toolName],
  );
  const botWorkEnabled = useDesktopBotWorkEnabled();
  const workCall = useMemo(
    () =>
      botWorkEnabled
        ? readBotWorkToolCall(toolName, result, brand.tools.namespace)
        : null,
    [botWorkEnabled, result, toolName],
  );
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
          visualOwner
            ? JSON.stringify({ title: visualOwner.reference.title })
            : input,
          toolDisplayScope,
        );
  const displayLabel =
    label ??
    agentSecretToolRowLabel(
      toolName,
      input,
      result ? { text: result.output, isError: result.isError } : null,
    ) ??
    derivedLabel;
  const family = getToolFamilyFromName(toolName, toolDisplayScope, input);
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
      ? interruptedToolCallResult()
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
  const openedDecisionId =
    botsEnabled && botDecisionsEnabled
      ? readBotDecisionOpenToolCall(
          toolName,
          input,
          result,
          brand.tools.namespace,
        )
      : null;
  const actionCard = openedDecisionId ? (
    <BotDecisionChatCard decisionId={openedDecisionId} />
  ) : botProposalId ? (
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
        {actionCard}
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
        expandedAction={
          visualOwner ? (
            <ChatVisualSourceButton owner={visualOwner} />
          ) : undefined
        }
      />
      {authRecoveryCard}
      {actionCard}
    </>
  );
});
