import type { JSX } from 'react';

export function MacWindowControls({
  pitch = 20,
  className,
}: {
  readonly pitch?: 20 | 22;
  readonly className?: string;
}): JSX.Element {
  /* eslint-disable shadcn/no-raw-colors -- Apple's window-control colors, kept literal per the note above. */
  return (
    <svg
      aria-hidden="true"
      className={className}
      width={12 + pitch * 2}
      height={12}
      viewBox={`0 0 ${12 + pitch * 2} 12`}
    >
      <circle cx="6" cy="6" r="6" fill="#FF5F57" />
      <circle cx={6 + pitch} cy="6" r="6" fill="#FEBC2E" />
      <circle cx={6 + pitch * 2} cy="6" r="6" fill="#28C840" />
    </svg>
  );
  /* eslint-enable shadcn/no-raw-colors */
}
