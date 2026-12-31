'use client';

import { ControlButton } from '../primitives/Button';
import type { JSX } from 'react';
import { TerminalIcon } from '../icons/AppIcons';
import { Tooltip } from '../primitives/Tooltip';
import { ErrorBanner } from '../primitives/StatusBlocks';

export const TERMINAL_MODE_SHELL_CLASS =
  'outline-1 -outline-offset-1 outline-dashed outline-line-attention';

export const TERMINAL_MODE_ERROR_SHELL_CLASS =
  'outline-1 -outline-offset-1 outline-dashed outline-line-destructive';

export function TerminalModeLabel({
  error = null,
  hint = null,
}: {
  readonly error?: string | null;
  readonly hint?: string | null;
}): JSX.Element {
  if (error !== null) {
    return (
      <div className="pr-1 empty:hidden">
        <ErrorBanner
          errorSource="chat-input-terminal-mode-error"
          className=""
          error={error}
          testId="chat-input-terminal-mode-error"
        />
      </div>
    );
  }
  const label = (
    <span
      data-testid="chat-input-terminal-mode-label"
      className="pr-1 select-none whitespace-nowrap text-s fg-warning"
    >
      Terminal mode
    </span>
  );
  if (hint === null) return label;
  return (
    <>
      <span
        data-testid="chat-input-terminal-mode-hint"
        className="pr-1 min-w-0 select-none truncate text-s fg-tertiary"
        title={hint}
      >
        {hint}
      </span>
      {label}
    </>
  );
}

export interface TerminalRunButtonProps {
  readonly onRun: () => void;
  readonly disabled: boolean;
  readonly failed?: boolean;
  readonly dataTestId?: string;
  readonly tapTarget?: 'compact' | 'touch';
}

export function TerminalRunButton({
  onRun,
  disabled,
  failed = false,
  dataTestId,
  tapTarget = 'compact',
}: TerminalRunButtonProps): JSX.Element {
  return (
    <Tooltip label="Run terminal command">
      <ControlButton
        type="button"
        onClick={onRun}
        disabled={disabled}
        data-testid={dataTestId}
        presentation="terminal-composer-trigger"
        appearance={{
          tapTarget: tapTarget === 'touch' ? 'touch' : 'desktop',
          failed: !!failed,
        }}
        aria-label="Run terminal command"
      >
        <TerminalIcon size={16} aria-hidden />
      </ControlButton>
    </Tooltip>
  );
}
