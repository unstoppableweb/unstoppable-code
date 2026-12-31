import { Badge } from '../primitives/Badge';
import type { JSX } from 'react';
import { CheckIcon, DownloadIcon, StopIcon } from '../icons';
import { Button } from '../primitives/Button';
import { Tooltip } from '../primitives/Tooltip';
import { RefreshSpinner } from './RefreshSpinner';

interface MissingPluginsBadgeProps {
  count: number;
  testId?: string;
}

interface PluginInstallStatusCellProps {
  pluginName: string;
  needsInstall: boolean;
  installing: boolean;
  disabled?: boolean;
  error?: string;
  onInstall: () => void;
}

interface BulkInstallButtonProps {
  disabled?: boolean;
  missingCount: number;
  installing: boolean;
  progress?: { done: number; total: number };
  summary?: string;
  onClick: () => void;
}

export function MissingPluginsBadge({
  count,
  testId,
}: MissingPluginsBadgeProps): JSX.Element | null {
  if (count <= 0) {
    return null;
  }
  const label = `${count} ${count === 1 ? 'plugin' : 'plugins'} not installed`;
  return (
    <Tooltip label={label}>
      <Badge tone="warning" icon={DownloadIcon} data-testid={testId}>
        <span aria-hidden="true">{count}</span>
        <span className="sr-only">{label}</span>
      </Badge>
    </Tooltip>
  );
}

export function PluginInstallStatusCell({
  pluginName,
  needsInstall,
  installing,
  disabled = false,
  error,
  onInstall,
}: PluginInstallStatusCellProps): JSX.Element {
  if (needsInstall || installing) {
    return (
      <Tooltip
        label={error}
        clamp={false}
        replayBlock
        suppressed={!error || installing}
      >
        <Button
          variant={error && !installing ? 'ghost-destructive' : 'ghost'}
          size="sm"
          iconOnly
          data-testid={
            installing
              ? `plugin-install-status-${pluginName}`
              : `plugin-install-${pluginName}`
          }
          disabled={disabled && !installing}
          aria-disabled={installing || undefined}
          aria-busy={installing || undefined}
          onClick={(e) => {
            e.stopPropagation();
            if (disabled) {
              return;
            }
            onInstall();
          }}
          aria-label={
            installing
              ? `Installing ${pluginName}`
              : error
                ? `Try again to install ${pluginName}`
                : `Install ${pluginName}`
          }
        >
          {installing ? <RefreshSpinner spinning /> : <DownloadIcon />}
        </Button>
      </Tooltip>
    );
  }

  return (
    <span
      data-testid={`plugin-install-status-${pluginName}`}
      className="inline-flex justify-end fg-success"
      role="img"
      aria-label="Installed"
    >
      <CheckIcon />
    </span>
  );
}

export function BulkInstallButton({
  disabled = false,
  missingCount,
  installing,
  progress,
  summary,
  onClick,
}: BulkInstallButtonProps): JSX.Element | null {
  const showButton = missingCount > 0 || installing;
  const showSummary = !!summary && !installing;
  if (!showButton && !showSummary) {
    return null;
  }
  return (
    <div className="flex items-center gap-2">
      {showButton && (
        <Tooltip
          label="Cancel after the current install finishes"
          suppressed={!installing}
        >
          <Button
            variant="secondary"
            size="compact"
            data-testid="bulk-install-plugins"
            disabled={disabled}
            onClick={onClick}
          >
            {installing ? <StopIcon /> : <DownloadIcon />}
            {installing
              ? progress
                ? `Installing ${progress.done}/${progress.total}… (cancel)`
                : 'Installing… (cancel)'
              : `Install ${missingCount} ${
                  missingCount === 1 ? 'plugin' : 'plugins'
                }`}
          </Button>
        </Tooltip>
      )}
      {showSummary && (
        <span
          data-testid="bulk-install-summary"
          className="text-xs fg-secondary"
        >
          {summary}
        </span>
      )}
    </div>
  );
}
