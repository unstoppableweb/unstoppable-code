import { Fragment } from 'react';
import type { JSX } from 'react';
import { ForwardIcon } from '../icons/AppIcons';
import { Button } from '../primitives/Button';

export interface WorkPathPart {
  readonly key: string;
  readonly label: string;
  readonly onOpen?: () => void;
}

export interface WorkPathProps {
  readonly parts: readonly WorkPathPart[];
  readonly className?: string;
  readonly testId?: string;
}

export function WorkPath({
  parts,
  className,
  testId,
}: WorkPathProps): JSX.Element {
  return (
    <span
      data-testid={testId}
      className={`inline-flex min-w-0 max-w-full items-center gap-1 overflow-x-clip whitespace-nowrap focus-rings-inset${
        className ? ` ${className}` : ''
      }`}
    >
      {parts.map((part, index) => (
        <Fragment key={part.key}>
          {index > 0 && (
            <ForwardIcon
              size={12}
              aria-hidden="true"
              className="shrink-0 fg-quaternary"
            />
          )}
          {part.onOpen === undefined ? (
            <span className="min-w-0 truncate" title={part.label}>
              {part.label}
            </span>
          ) : (
            <Button
              type="button"
              variant="link"
              onClick={(event): void => {
                event.stopPropagation();
                part.onOpen?.();
              }}
              className="relative min-w-0 before:absolute before:inset-x-0 before:content-[''] pointer-coarse:before:-inset-y-3.5"
            >
              <span className="block truncate" title={part.label}>
                {part.label}
              </span>
            </Button>
          )}
        </Fragment>
      ))}
    </span>
  );
}
