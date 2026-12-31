import type { JSX, ReactNode } from 'react';

export interface FoldRevealProps {
  open: boolean;
  children: ReactNode;
  className?: string;
}

export function FoldReveal({
  open,
  children,
  className,
}: FoldRevealProps): JSX.Element {
  return (
    <span
      aria-hidden={open ? undefined : true}
      data-fold-open={open}
      className={`grid shrink-0 transition-opacity duration-200 ease-out motion-reduce:transition-none ${
        open ? 'grid-cols-[1fr]' : 'grid-cols-[0fr] opacity-0'
      } ${className ?? ''}`}
    >
      <span className="flex min-w-0 items-center overflow-hidden whitespace-nowrap">
        {children}
      </span>
    </span>
  );
}
