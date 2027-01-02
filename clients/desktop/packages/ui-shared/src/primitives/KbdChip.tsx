import type { JSX } from 'react';

export interface KbdChipProps {
  shortcut: string;
}

export function KbdChip({ shortcut }: KbdChipProps): JSX.Element {
  return (
    <kbd
      aria-hidden="true"
      data-testid="kbd-chip"
      className="ml-0.5 inline-flex h-4.5 min-w-4.5 shrink-0 items-center justify-center whitespace-nowrap rounded-full bg-current/10 px-1.25 font-sans text-2xs font-normal leading-none tabular-nums"
    >
      <span className="opacity-70">{shortcut}</span>
    </kbd>
  );
}
