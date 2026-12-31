import type { JSX, MouseEvent } from 'react';
import { InfoIcon } from '../icons/InfoIcon';
import { Button } from '../primitives/Button';
import { Tooltip } from '../primitives/Tooltip';

export interface SourceInfoButtonProps {
  onClick: () => void;
  ariaLabel: string;
  title?: string;
  dataTestId?: string;
}

export function SourceInfoButton({
  onClick,
  ariaLabel,
  title = 'Source info',
  dataTestId,
}: SourceInfoButtonProps): JSX.Element {
  return (
    <span className="-my-1.5 inline-flex shrink-0 opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100 pointer-coarse:opacity-100">
      <Tooltip label={title}>
        <Button
          variant="ghost"
          size="sm"
          iconOnly
          data-testid={dataTestId}
          onClick={(event: MouseEvent<HTMLButtonElement>): void => {
            event.stopPropagation();
            onClick();
          }}
          aria-label={ariaLabel}
        >
          <InfoIcon />
        </Button>
      </Tooltip>
    </span>
  );
}
