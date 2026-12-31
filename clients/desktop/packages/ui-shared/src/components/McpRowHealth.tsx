import type { JSX } from 'react';
import type { McpRowHealthModel } from '../lib/mcp-row-health';
import { Dot } from '../primitives/Badge';
import { Tooltip } from '../primitives/Tooltip';
import { ControlButton } from '../primitives/Button';
import { AlertTriangle, CheckIcon } from '../icons/AppIcons';
import { LoadingSpinner } from '../primitives/LoadingSpinner';
import { useItemStateMarks } from './ItemStateMark';

const DOT_TONE = {
  positive: 'success',
  destructive: 'danger',
  neutral: 'filter',
} as const;

const TONE_CLASS = {
  positive: 'fg-success',
  destructive: 'fg-destructive',
  neutral: 'fg-secondary',
} as const;

const MCP_CHECK_FEEDBACK_TEXT = {
  checking: 'Checking…',
  connected: 'Connected',
  failed: "Couldn't connect",
} as const;

export interface McpRowHealthProps {
  readonly name: string;
  readonly model: McpRowHealthModel;
  readonly testId: string;
  readonly checkedLabel?: string;
  readonly announce?: boolean;
}

export function McpRowAttention({
  name,
  label,
  action,
  checkedLabel,
  testId,
  instruction: instructionOverride,
  blockedDetail,
  showLabel = false,
}: {
  readonly name: string;
  readonly label: string;
  readonly action: McpRowHealthModel['action'];
  readonly checkedLabel?: string;
  readonly testId: string;
  readonly instruction?: string;
  readonly blockedDetail?: string;
  readonly showLabel?: boolean;
}): JSX.Element {
  const instruction =
    instructionOverride ??
    (action === 'connect'
      ? `Open ${name} to log in.`
      : action === 'reconnect'
        ? `Open ${name} to reconnect.`
        : `Open ${name} for details.`);
  const message = `${label}. ${instruction}${checkedLabel ? ` ${checkedLabel}.` : ''}`;
  return (
    <Tooltip
      label={
        blockedDetail === undefined ? (
          message
        ) : (
          <>
            <span>{message}</span>
            <span>{blockedDetail}</span>
          </>
        )
      }
      clamp={false}
      className="pointer-events-auto"
      showOnPress
      replayBlock
    >
      <ControlButton
        presentation="agent-block-output"
        appearance={{ tone: 'warning', layout: 'icon', touch: 'clipped' }}
        aria-label={message}
        data-testid={testId}
      >
        <AlertTriangle
          width={13}
          height={13}
          aria-hidden="true"
          className="shrink-0"
        />
        {showLabel && <span className="fg-primary">{label}</span>}
      </ControlButton>
    </Tooltip>
  );
}

export function McpRowHealth({
  name,
  model,
  testId,
  checkedLabel,
  announce,
}: McpRowHealthProps): JSX.Element {
  const neutralText = useItemStateMarks();
  if (model.tone === 'attention')
    return (
      <McpRowAttention
        name={name}
        label={model.text}
        action={model.action}
        checkedLabel={checkedLabel}
        testId={testId}
        showLabel={neutralText}
      />
    );
  return (
    <Tooltip
      label={checkedLabel}
      clamp={false}
      className="pointer-events-auto"
      disabled={checkedLabel === undefined}
    >
      <span
        data-testid={testId}
        className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap text-xs ${neutralText ? 'fg-secondary' : TONE_CLASS[model.tone]}`}
      >
        <Dot tone={DOT_TONE[model.tone]} data-testid={`${testId}-dot`} />
        <span>{model.text}</span>
        {announce !== undefined && (
          <span role="status" className="sr-only">
            {announce ? model.text : ''}
          </span>
        )}
      </span>
    </Tooltip>
  );
}

export function McpRowCheckFeedback({
  kind,
  testId,
  checkedAgo,
}: {
  readonly kind: 'checking' | 'connected' | 'failed';
  readonly testId: string;
  readonly checkedAgo?: string;
}): JSX.Element {
  const neutralText = useItemStateMarks();
  return (
    <span
      className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap text-xs ${kind === 'failed' && !neutralText ? TONE_CLASS.destructive : 'fg-secondary'}`}
    >
      <span
        role="status"
        data-testid={testId}
        data-check-feedback={kind}
        className="inline-flex items-center gap-1.5"
      >
        {kind === 'checking' ? (
          <LoadingSpinner sizePx={12} decorative />
        ) : kind === 'failed' ? (
          <Dot tone={DOT_TONE.destructive} data-testid={`${testId}-dot`} />
        ) : (
          <CheckIcon size="xs" aria-hidden className="fg-success" />
        )}
        <span>{MCP_CHECK_FEEDBACK_TEXT[kind]}</span>
      </span>
      {kind === 'connected' && checkedAgo !== undefined ? (
        <span data-testid={`${testId}-age`}>· {checkedAgo}</span>
      ) : null}
    </span>
  );
}
