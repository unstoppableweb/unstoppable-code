import { useMemo, type JSX, type ReactNode } from 'react';
import {
  AnsiOutput,
  Button,
  CopyButton,
  DialogModal,
} from '@canopy/ui-shared/components';
import { OPERATIONAL_STATUS_COLORS } from '@canopy/ui-shared/lib';

export type RunOutputStatus = 'active' | 'success' | 'paused' | 'failed';

export type RunOutcome =
  | { readonly kind: 'running' | 'stopping' | 'start-failed' }
  | {
      readonly kind: 'succeeded' | 'failed' | 'timed-out' | 'stopped';
      readonly durationMs: number;
    };

export function formatRunDuration(durationMs: number): string {
  const milliseconds = Math.max(0, Math.round(durationMs));
  if (milliseconds < 1000) return `${milliseconds}ms`;
  const seconds = Math.max(0, Math.round(durationMs / 1000));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m ${seconds % 60}s`;
  return `${seconds}s`;
}

export function describeRunOutcome(outcome: RunOutcome): string {
  switch (outcome.kind) {
    case 'running':
      return 'Running…';
    case 'stopping':
      return 'Stopping…';
    case 'start-failed':
      return 'Failed to start';
    case 'succeeded':
      return `Succeeded in ${formatRunDuration(outcome.durationMs)}`;
    case 'timed-out':
      return `Timed out after ${formatRunDuration(outcome.durationMs)}`;
    case 'stopped':
      return `Stopped after ${formatRunDuration(outcome.durationMs)}`;
    case 'failed':
      return `Failed after ${formatRunDuration(outcome.durationMs)}`;
  }
}

// eslint-disable-next-line no-control-regex
const ANSI_CSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

export interface RunOutputModalProps {
  title: string;
  titleId: string;
  summary: string;
  status: RunOutputStatus;
  outputLines: readonly string[];
  isRunning: boolean;
  onClose: () => void;
  onStop?: () => void;
  stopLabel?: string;
  stopDisabled?: boolean;
  headerActions?: ReactNode;
  searchSlot?: ReactNode;
  devServerSlot?: ReactNode;
  emptyText: string;
  ansiSearchQuery?: string;
  ansiActiveMatchIndex?: number;
  ansiOnMatchCountChange?: (count: number) => void;
}

export function RunOutputModal({
  title,
  titleId,
  summary,
  status,
  outputLines,
  isRunning,
  onClose,
  onStop,
  stopLabel,
  stopDisabled,
  headerActions,
  searchSlot,
  devServerSlot,
  emptyText,
  ansiSearchQuery,
  ansiActiveMatchIndex,
  ansiOnMatchCountChange,
}: RunOutputModalProps): JSX.Element {
  const copyText = useMemo(
    () => outputLines.join('\n').replace(ANSI_CSI, ''),
    [outputLines],
  );
  return (
    <DialogModal
      inset="flush"
      onClose={onClose}
      title={title}
      subtitle={
        <span className={OPERATIONAL_STATUS_COLORS[status].foreground}>
          {summary}
        </span>
      }
      titleId={titleId}
      maxWidth="3xl"
      minHeight="24rem"
      topRightActions={
        <>
          {devServerSlot}
          {isRunning && onStop && (
            <Button
              type="button"
              variant="ghost-destructive"
              size="compact"
              onClick={onStop}
              disabled={stopDisabled}
            >
              {stopLabel ?? 'Stop'}
            </Button>
          )}
          {headerActions}
          {copyText !== '' && <CopyButton value={copyText} />}
        </>
      }
    >
      <div
        className="flex min-h-0 flex-1 flex-col overflow-hidden"
        data-testid="run-output-body"
      >
        {searchSlot && (
          <div className="px-6 pb-3 pt-3" data-testid="run-output-controls">
            {searchSlot}
          </div>
        )}
        <AnsiOutput
          lines={outputLines}
          variant="reader"
          className="min-h-0 flex-1"
          placeholder={emptyText}
          searchQuery={ansiSearchQuery}
          activeMatchIndex={ansiActiveMatchIndex}
          onMatchCountChange={ansiOnMatchCountChange}
        />
      </div>
    </DialogModal>
  );
}
