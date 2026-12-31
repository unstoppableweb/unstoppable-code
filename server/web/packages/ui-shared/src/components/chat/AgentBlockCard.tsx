import { CodeBlock } from '../../primitives/CodeBlock';
import { ControlButton } from '../../primitives/Button';
import {
  THINKING_LEVEL_LABELS,
  isThinkingLevel,
} from '@canopy/protocol/thinking';
import { useEffect, useRef, useState, type JSX, type ReactNode } from 'react';
import { AgentIcon } from '../../icons';
import { Stack } from '../../primitives/Stack';
import {
  CHAT_META_TEXT_CLASS,
  STEP_GROUP_BODY_CLASS,
  STEP_ROW_BODY_CLASS,
  StepRow,
} from './StepRow';
import { formatDuration, formatTokenCount } from '../../lib/format-usage';
import { AgentCardOpenChatAction } from './AgentCardOpenChatAction';
import { ToolCallCard, toolCallResultFrom } from './ToolCallCard';
import { REPLAY_BLOCK_CLASS } from '../../lib/replay-privacy';

function formatReasoningEffort(reasoningEffort: string): string {
  if (isThinkingLevel(reasoningEffort)) {
    if (reasoningEffort === 'low') {
      return 'Low';
    }
    return THINKING_LEVEL_LABELS[reasoningEffort];
  }
  return reasoningEffort.charAt(0).toUpperCase() + reasoningEffort.slice(1);
}

export interface AgentBlockUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;
  toolUses?: number;
  apiCalls?: number;
  durationMs?: number;
  contextTokens?: number;
  contextWindow?: number;
  totalCostUsd?: number;
  model?: string;
}

export interface AgentBlockCardProps {
  subagentType: string;
  description?: string;
  runInBackground?: boolean;
  usage?: AgentBlockUsage;
  result?: string;
  prompt?: string;
  model?: string;
  reasoningEffort?: string;
  isError?: boolean;
  subBlocks?: ReactNode;
  isRunning?: boolean;
  dataTestId?: string;
  toolUseId?: string;
  usageOverride?: ReactNode;
  metadata?: ReactNode;
  onOpenChat?: () => void;
  onExpandedChange?: (expanded: boolean) => void;
  headerStatus?: ReactNode;
  headerTrailing?: ReactNode;
  headerAction?: ReactNode;
  expandLabel?: string;
  collapseLabel?: string;
  forceExpanded?: boolean;
}

const DEFAULT_CONTEXT_WINDOW = 200_000;

function defaultUsageCells(usage: AgentBlockUsage): ReactNode {
  const contextTokens = usage.contextTokens ?? 0;
  const outputTokens = usage.outputTokens ?? 0;
  const toolUses = usage.toolUses ?? 0;
  const apiCalls = usage.apiCalls ?? 0;
  const durationMs = usage.durationMs ?? 0;
  if (usage.apiCalls !== undefined && apiCalls <= 0) return null;
  const items = [
    contextTokens > 0 && contextCell(contextTokens, usage.contextWindow),
    outputTokens > 0 && (
      <span key="output">{formatTokenCount(outputTokens)} output</span>
    ),
    countCell('toolUses', toolUses, 'tool use', 'tool uses'),
    countCell('apiCalls', apiCalls, 'API call', 'API calls'),
    durationMs > 0 && (
      <span key="durationMs">{formatDuration(durationMs)}</span>
    ),
    usage.model && (
      <span key="model" className="max-w-40 truncate">
        {usage.model}
      </span>
    ),
  ].filter((item) => item !== false && item !== undefined && item !== '');
  return items.length > 0 ? items : null;
}

function countCell(
  key: string,
  count: number,
  one: string,
  many: string,
): JSX.Element | false {
  return (
    count > 0 && (
      <span key={key}>
        {count} {count === 1 ? one : many}
      </span>
    )
  );
}

function contextCell(
  contextTokens: number,
  reportedWindow: number | undefined,
): JSX.Element {
  const contextWindow = reportedWindow || DEFAULT_CONTEXT_WINDOW;
  return (
    <span key="context">
      {formatTokenCount(contextTokens)} / {formatTokenCount(contextWindow)}{' '}
      context ({Math.min((contextTokens / contextWindow) * 100, 100).toFixed(1)}
      %)
    </span>
  );
}

function AgentBodyToggle({
  open,
  onToggle,
  showLabel,
  hideLabel,
  children,
}: {
  open: boolean;
  onToggle: () => void;
  showLabel: string;
  hideLabel: string;
  children: string;
}): JSX.Element {
  return (
    <Stack gap="tight" align="start">
      <ControlButton
        type="button"
        aria-expanded={open}
        onClick={onToggle}
        presentation="agent-block-output"
        appearance={{}}
      >
        {open ? hideLabel : showLabel}
      </ControlButton>
      {open && (
        <CodeBlock
          variant="output-preview"
          replay="block"
          className="max-h-75 self-stretch"
        >
          {children}
        </CodeBlock>
      )}
    </Stack>
  );
}

export function AgentBlockCard({
  subagentType,
  description,
  runInBackground = false,
  usage,
  result,
  prompt,
  model,
  reasoningEffort,
  isError = false,
  subBlocks,
  isRunning = false,
  dataTestId,
  toolUseId,
  usageOverride,
  metadata,
  onOpenChat,
  onExpandedChange,
  headerStatus,
  headerTrailing,
  headerAction,
  expandLabel,
  collapseLabel,
  forceExpanded = false,
}: AgentBlockCardProps): JSX.Element {
  const [open, setIsExpanded] = useState(false);
  const isExpanded = forceExpanded || open;
  const [resultOpen, setShowResult] = useState(false);
  const showResult = forceExpanded || resultOpen;
  const [showPrompt, setShowPrompt] = useState(false);
  const onExpandedChangeRef = useRef(onExpandedChange);
  const lastReportedExpansion = useRef(false);

  useEffect((): void => {
    onExpandedChangeRef.current = onExpandedChange;
  }, [onExpandedChange]);

  useEffect((): void => {
    if (lastReportedExpansion.current !== isExpanded) {
      lastReportedExpansion.current = isExpanded;
      onExpandedChangeRef.current?.(isExpanded);
    }
  }, [isExpanded]);

  useEffect(
    (): (() => void) => (): void => {
      if (lastReportedExpansion.current) {
        lastReportedExpansion.current = false;
        onExpandedChangeRef.current?.(false);
      }
    },
    [],
  );

  const preview =
    description && description.length > 80
      ? description.slice(0, 80) + '…'
      : (description ?? '');

  const usageCells = usage ? (usageOverride ?? defaultUsageCells(usage)) : null;
  const shouldShowSubagentType = subagentType.trim().toLowerCase() !== 'agent';

  const displayResult =
    result === undefined
      ? null
      : toolCallResultFrom({ output: result, isError });
  if (displayResult?.kind === 'blocked') {
    const agentLabel = shouldShowSubagentType
      ? `${subagentType} agent`
      : 'agent';
    return (
      <ToolCallCard
        toolName="Agent"
        toolFamily="agent"
        label={`Didn’t run ${agentLabel}${description ? ` · ${description}` : ''}`}
        input={prompt}
        result={displayResult}
        dataTestId={dataTestId}
      />
    );
  }
  const header = (
    <StepRow
      step
      icon={<AgentIcon />}
      label={
        <>
          {headerStatus}
          {shouldShowSubagentType ? `${subagentType} agent` : 'Agent'}
          {runInBackground ? ' (background)' : ''}
        </>
      }
      detail={
        (!isExpanded || !prompt) && preview ? (
          <span className={REPLAY_BLOCK_CLASS}>{preview}</span>
        ) : undefined
      }
      running={isRunning}
      failed={isError}
      expandable
      isOpen={isExpanded}
      onToggle={(): void => setIsExpanded((prev) => !prev)}
      ariaLabel={isExpanded ? collapseLabel : expandLabel}
      status={headerTrailing}
      extent={headerAction != null ? 'remaining' : undefined}
    />
  );
  return (
    <div data-testid={dataTestId} data-tool-use-id={toolUseId}>
      {headerAction != null ? (
        <div className="flex items-center gap-2">
          {header}
          <span className="flex shrink-0 items-center">{headerAction}</span>
        </div>
      ) : (
        header
      )}

      {isExpanded && (
        <div className={STEP_ROW_BODY_CLASS} data-chat-reveal-body="">
          <Stack gap="inline">
            {onOpenChat ? (
              <AgentCardOpenChatAction onOpenChat={onOpenChat} />
            ) : null}
            {metadata}
            {(model || reasoningEffort) && (
              <div
                data-testid="agent-block-configuration"
                className={`flex flex-wrap gap-x-3 gap-y-0.5 ${CHAT_META_TEXT_CLASS}`}
              >
                {model && <span>Model: {model}</span>}
                {reasoningEffort && (
                  <span>Effort: {formatReasoningEffort(reasoningEffort)}</span>
                )}
              </div>
            )}
            {usageCells && (
              <div
                data-testid="agent-block-usage-grid"
                className={`flex flex-wrap items-center gap-x-3 gap-y-0.5 tabular-nums ${CHAT_META_TEXT_CLASS}`}
              >
                {usageCells}
              </div>
            )}

            {subBlocks != null ? (
              <div className={STEP_GROUP_BODY_CLASS}>{subBlocks}</div>
            ) : isRunning && description ? (
              <p className={`${REPLAY_BLOCK_CLASS} fg-secondary`}>
                {description}
              </p>
            ) : null}

            {result && (
              <AgentBodyToggle
                open={showResult}
                onToggle={(): void => setShowResult((prev) => !prev)}
                showLabel="Show result"
                hideLabel="Hide result"
              >
                {displayResult?.content ?? result}
              </AgentBodyToggle>
            )}

            {prompt && (
              <AgentBodyToggle
                open={showPrompt}
                onToggle={(): void => setShowPrompt((prev) => !prev)}
                showLabel="Show prompt"
                hideLabel="Hide prompt"
              >
                {prompt}
              </AgentBodyToggle>
            )}
          </Stack>
        </div>
      )}
    </div>
  );
}
