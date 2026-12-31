import { ControlButton } from '../primitives/Button';
import {
  forwardRef,
  type ButtonHTMLAttributes,
  type JSX,
  type ReactNode,
} from 'react';

export interface SuggestionRowProps extends Omit<
  ButtonHTMLAttributes<HTMLButtonElement>,
  'className'
> {
  replayMask?: boolean;
  icon: ReactNode;
  multiline?: boolean;
  trailingControl?: boolean | 'wide';
  tone?: 'default' | 'muted';
}

export const SuggestionRow = forwardRef<HTMLButtonElement, SuggestionRowProps>(
  function SuggestionRow(
    {
      icon,
      multiline = false,
      children,
      replayMask = false,
      type = 'button',
      trailingControl = false,
      tone = 'default',
      ...props
    },
    ref,
  ): JSX.Element {
    return (
      <ControlButton
        ref={ref}
        type={type}
        presentation="suggestion-row"
        appearance={{ tone, trailingControl, replayMask }}
        {...props}
      >
        <span className="flex h-8 w-8 shrink-0 items-center justify-start pl-2 fg-tertiary">
          {icon}
        </span>
        <span className={multiline ? 'min-w-0' : 'min-w-0 truncate'}>
          {children}
        </span>
      </ControlButton>
    );
  },
);

export function SuggestionRowTrailing({
  children,
}: {
  children: ReactNode;
}): JSX.Element {
  return (
    <div className="absolute right-2.5 top-1/2 z-10 flex -translate-y-1/2 items-center gap-1 pointer-coarse:gap-4">
      {children}
    </div>
  );
}
