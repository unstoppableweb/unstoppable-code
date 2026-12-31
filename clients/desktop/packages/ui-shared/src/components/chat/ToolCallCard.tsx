import { REPLAY_BLOCK_CLASS } from '../../lib/replay-privacy';
import { Stack } from '../../primitives/Stack';
import { TURN_OUTCOME_UNKNOWN_IMPACT } from './turn-outcome-label';
import { useState, type JSX, type ReactNode } from 'react';
import { z } from 'zod';
import { MODEL_GATEWAY_MAX_DISCOVERED_MODELS } from '@canopy/protocol/canopy-server';
import {
  readToolInterruption,
  type ToolInterruption,
} from '@canopy/protocol/remote-control/shell';
import { ShieldIcon, StopIcon } from '../../icons/AppIcons';
import {
  StepTenseProvider,
  useChatAppName,
  type StepTense,
} from '../chat-look';
import {
  isAskUserQuestionToolName,
  readableToolInput,
  toolRowShowsWholeInput,
} from './tool-display';
import {
  TOOL_APPROVAL_WAITING_LABEL,
  useToolApprovalWait,
} from './tool-approval-wait';
import { STEP_ROW_BODY_CLASS, StepRow } from './StepRow';
import { ToolCallBox, ToolCallBoxLabelContext } from './ToolCallBox';
import {
  classifyToolDenial,
  stripHookErrorPrefix,
  toolDenialDetail,
  toolDenialHeading,
  type ToolDenial,
} from './tool-denial';
import {
  getToolFamilyIcon,
  type RemoteControlChatToolFamily,
} from './tool-display-info';

export type ToolCallResult =
  | { kind: 'text' | 'error'; content: string }
  | { kind: 'blocked'; content: string; denial: ToolDenial }
  | { kind: 'interrupted'; content: string; interruption: ToolInterruption };

export type ToolCallStatus =
  | 'pending'
  | 'success'
  | 'error'
  | 'blocked'
  | 'interrupted';

const gatewayConnectCall = z.object({
  action: z.object({ type: z.literal('settings.ai_gateway.connect') }),
});
const gatewayConnectResult = z.object({
  ok: z.literal(true),
  result: z.object({
    status: z.literal('connected'),
    models: z.array(z.unknown()).max(MODEL_GATEWAY_MAX_DISCOVERED_MODELS),
  }),
});

function gatewayConnectionDetail(
  input: string | undefined,
  result: ToolCallResult | null | undefined,
): string | undefined {
  if (
    !input?.includes('settings.ai_gateway.connect') ||
    result?.kind !== 'text'
  )
    return undefined;
  try {
    const call: unknown = JSON.parse(input);
    if (!gatewayConnectCall.safeParse(call).success) return undefined;
    const output: unknown = JSON.parse(result.content);
    const parsed = gatewayConnectResult.safeParse(output);
    if (!parsed.success) return undefined;
    return `settings.ai_gateway.connect · ${parsed.data.result.models.length} models`;
  } catch {
    return undefined;
  }
}

export const TOOL_INTERRUPTED_EXPLANATION =
  'No result was recorded. Any changes this step made before it stopped are still in place.';

export function interruptedToolCallResult(
  interruption: ToolInterruption = { reason: 'unknown', at: 0 },
): ToolCallResult {
  return {
    kind: 'interrupted',
    content: TOOL_INTERRUPTED_EXPLANATION,
    interruption,
  };
}

export function toolInterruptionDetail(
  interruption: ToolInterruption,
  brandAppName: string | undefined,
): string {
  return interruption.reason === 'app_restart' && brandAppName
    ? `Interrupted when ${brandAppName} closed`
    : 'Interrupted';
}

export function toolCallResultFrom({
  output,
  isError,
  interruption,
}: {
  output: string;
  isError: boolean;
  interruption?: ToolInterruption;
}): ToolCallResult {
  if (interruption) return interruptedToolCallResult(interruption);
  if (!isError) return { kind: 'text', content: output };
  const denial = classifyToolDenial(output);
  if (denial != null) {
    return { kind: 'blocked', content: denial.message, denial };
  }
  return { kind: 'error', content: stripHookErrorPrefix(output) };
}

export function toolCallResultHeading(result: ToolCallResult): string {
  if (result.kind === 'blocked') return toolDenialHeading(result.denial);
  if (result.kind === 'interrupted') return 'Interrupted';
  return result.kind === 'error' ? 'Error' : 'Output';
}

function isProseResult(result: ToolCallResult): boolean {
  return result.kind === 'blocked' || result.kind === 'interrupted';
}

export function ToolCallResultSection({
  result,
  children,
  labelled = true,
}: {
  result: ToolCallResult;
  children?: ReactNode;
  labelled?: boolean;
}): JSX.Element {
  const prose = isProseResult(result);
  const label = labelled ? toolCallResultHeading(result) : undefined;
  return (
    <Stack gap="tight">
      {children != null ? (
        <ToolCallBoxLabelContext.Provider value={label}>
          {children}
        </ToolCallBoxLabelContext.Provider>
      ) : prose ? (
        <p className="text-s fg-secondary">{result.content}</p>
      ) : result.content.length > 0 ? (
        <ToolCallBox label={label} dataTestId="tool-call-result-box">
          {result.content}
        </ToolCallBox>
      ) : null}
      {result.kind === 'error' && (
        <p
          className="text-xs fg-secondary"
          data-testid="tool-call-error-impact"
        >
          {TURN_OUTCOME_UNKNOWN_IMPACT}
        </p>
      )}
    </Stack>
  );
}

export interface ToolCallBodyProps {
  toolName: string;
  input?: string;
  result?: ToolCallResult | null;
  output?: ReactNode;
}

export function ToolCallBody({
  toolName,
  input,
  result,
  output,
}: ToolCallBodyProps): JSX.Element | null {
  const shownInput =
    input != null && input.length > 0 ? readableToolInput(toolName, input) : '';
  const hasOutputBox =
    result != null &&
    (output != null || (!isProseResult(result) && result.content.length > 0));
  const showResult =
    result != null &&
    (output != null || result.content.length > 0 || result.kind === 'error');
  const showInput =
    shownInput.trim().length > 0 &&
    !(showResult && toolRowShowsWholeInput(toolName, input ?? ''));
  const labelled = showInput && hasOutputBox;
  if (!showInput && !showResult) return null;
  return (
    <Stack gap="inline">
      {showInput && (
        <ToolCallBox label={labelled ? 'Input' : undefined}>
          {shownInput}
        </ToolCallBox>
      )}
      {showResult && (
        <ToolCallResultSection result={result} labelled={labelled}>
          {output}
        </ToolCallResultSection>
      )}
    </Stack>
  );
}

function resolveToolCallStatus(
  status: ToolCallStatus | undefined,
  result: ToolCallResult | null | undefined,
): ToolCallStatus {
  if (result?.kind === 'blocked' && (status == null || status === 'error')) {
    return 'blocked';
  }
  if (
    result?.kind === 'interrupted' &&
    (status == null || status === 'error')
  ) {
    return 'interrupted';
  }
  if (status != null) return status;
  if (result == null) return 'pending';
  return result.kind === 'error' ? 'error' : 'success';
}

const STATUS_TENSE: Record<ToolCallStatus, StepTense> = {
  pending: 'running',
  success: 'done',
  error: 'failed',
  blocked: 'blocked',
  interrupted: 'interrupted',
};

export function readToolCallResult(value: unknown): ToolCallResult | null {
  let result: unknown = value;
  if (typeof result === 'string') {
    try {
      result = JSON.parse(result);
    } catch {
      return null;
    }
  }
  if (result === null || typeof result !== 'object' || Array.isArray(result)) {
    return null;
  }
  const output =
    'output' in result && typeof result.output === 'string'
      ? result.output
      : 'content' in result && typeof result.content === 'string'
        ? result.content
        : 'text' in result && typeof result.text === 'string'
          ? result.text
          : null;
  if (output === null) return null;
  const interruption =
    'interruption' in result
      ? readToolInterruption(result.interruption)
      : undefined;
  return toolCallResultFrom({
    output,
    isError: 'isError' in result && result.isError === true,
    ...(interruption ? { interruption } : {}),
  });
}

export interface ToolCallCardProps {
  toolFamily?: RemoteControlChatToolFamily;
  toolName: string;
  label?: ReactNode;
  icon?: ReactNode;
  appIcon?: ReactNode;
  input?: string;
  result?: ToolCallResult | null;
  status?: ToolCallStatus;
  brandAppName?: string;
  defaultCollapsed?: boolean;
  forceExpanded?: boolean;
  awaitingApproval?: boolean;
  expandedSlot?: ReactNode;
  expandedAction?: ReactNode;
  dataTestId?: string;
  toolUseId?: string;
}

export function ToolCallCard({
  toolFamily,
  toolName,
  label,
  icon,
  appIcon,
  input,
  result,
  status,
  brandAppName,
  defaultCollapsed = true,
  forceExpanded = false,
  awaitingApproval,
  expandedSlot,
  expandedAction,
  dataTestId,
  toolUseId,
}: ToolCallCardProps): JSX.Element {
  const [open, setIsOpen] = useState(!defaultCollapsed);
  const isOpen = forceExpanded || open;
  const Icon = getToolFamilyIcon(toolFamily);
  const renderedIcon =
    icon ?? (toolFamily === 'canopy' && appIcon != null ? appIcon : <Icon />);

  const resolvedStatus = resolveToolCallStatus(status, result);
  const gatewayDetail =
    resolvedStatus === 'success'
      ? gatewayConnectionDetail(input, result)
      : undefined;
  const approvalWait = useToolApprovalWait();
  const isWaiting =
    resolvedStatus === 'pending' &&
    !isAskUserQuestionToolName(toolName) &&
    (awaitingApproval ??
      approvalWait.isCallWaiting({
        toolName,
        ...(toolUseId !== undefined ? { toolUseId } : {}),
        ...(input !== undefined ? { input } : {}),
      }));
  const isPending = resolvedStatus === 'pending' && !isWaiting;
  const isError = resolvedStatus === 'error';
  const denial = result?.kind === 'blocked' ? result.denial : null;
  const contextAppName = useChatAppName();
  const isInterrupted = resolvedStatus === 'interrupted';
  const interruption: ToolInterruption | null = isInterrupted
    ? result?.kind === 'interrupted'
      ? result.interruption
      : { reason: 'unknown', at: 0 }
    : null;
  const statusIcon =
    denial != null ? (
      <ShieldIcon />
    ) : interruption != null ? (
      <StopIcon aria-hidden="true" />
    ) : (
      renderedIcon
    );
  const statusWords = isWaiting ? (
    <span data-testid="tool-call-waiting">{TOOL_APPROVAL_WAITING_LABEL}</span>
  ) : denial != null ? (
    <span data-testid="tool-call-blocked">{toolDenialDetail(denial)}</span>
  ) : interruption != null ? (
    <span data-testid="tool-call-interrupted">
      {toolInterruptionDetail(interruption, brandAppName ?? contextAppName)}
    </span>
  ) : undefined;
  return (
    <div
      data-testid={dataTestId}
      data-tool-use-id={toolUseId}
      data-tool-name={toolName}
      data-tool-status={resolvedStatus}
      data-tool-interruption={interruption?.reason}
      data-chat-disclosure=""
      data-tool-approval={isWaiting ? 'waiting' : undefined}
    >
      <StepTenseProvider
        value={isWaiting ? 'waiting' : STATUS_TENSE[resolvedStatus]}
      >
        <StepRow
          prioritizeDetail
          icon={statusIcon}
          step
          label={
            <span className={REPLAY_BLOCK_CLASS}>{label ?? toolName}</span>
          }
          detail={statusWords == null ? gatewayDetail : undefined}
          extent="fill"
          status={statusWords}
          running={isPending}
          failed={isError}
          expandable
          isOpen={isOpen}
          onToggle={(): void => setIsOpen((prev) => !prev)}
        />
      </StepTenseProvider>
      {isOpen && (
        <div className={STEP_ROW_BODY_CLASS} data-chat-reveal-body="">
          {(expandedAction != null ? (
            <div className="p-2 empty:p-0">{expandedAction}</div>
          ) : (
            expandedSlot
          )) ?? (
            <ToolCallBody toolName={toolName} input={input} result={result} />
          )}
        </div>
      )}
    </div>
  );
}
