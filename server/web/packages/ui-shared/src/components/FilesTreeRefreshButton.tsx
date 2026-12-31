import type { JSX } from 'react';
import { RefreshIcon as CentralRefreshIcon } from '../icons/AppIcons';
import { Button } from '../primitives/Button';
import { useIconStyle } from './icon-style';
import { RefreshSpinner } from './RefreshSpinner';
import { Tooltip } from '../primitives/Tooltip';

export type FilesTreeRefreshButtonDensity = 'compact' | 'comfortable';

export interface FilesTreeRefreshButtonProps {
  readonly onClick: () => void;
  readonly disabled?: boolean;
  readonly spinning?: boolean;
  readonly density?: FilesTreeRefreshButtonDensity;
  readonly showTooltip?: boolean;
}

const LABEL = 'Refresh files';

const CENTRAL_ICON_CLASS_NAMES: Record<FilesTreeRefreshButtonDensity, string> =
  {
    compact: 'h-3 w-3',
    comfortable: 'h-4 w-4',
  };

export function FilesTreeRefreshButton({
  onClick,
  disabled = false,
  spinning = false,
  density = 'comfortable',
  showTooltip = true,
}: FilesTreeRefreshButtonProps): JSX.Element {
  const central = useIconStyle() === 'central';
  const button = (
    <Button
      variant="ghost"
      size="compact"
      iconOnly
      aria-label={LABEL}
      data-testid="files-tree-refresh"
      disabled={disabled}
      onClick={onClick}
    >
      {central ? (
        <CentralRefreshIcon
          className={`${CENTRAL_ICON_CLASS_NAMES[density]} ${spinning ? 'animate-spin' : ''}`}
        />
      ) : (
        <RefreshSpinner spinning={spinning} size="sm" />
      )}
    </Button>
  );
  return showTooltip ? <Tooltip label={LABEL}>{button}</Tooltip> : button;
}
