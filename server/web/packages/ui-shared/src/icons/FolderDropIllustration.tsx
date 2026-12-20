import { useId, type JSX } from 'react';

// The back is adapted from Central IconFolder1. The paper and the
// raised front lip belong only to the drag illustration.
export function FolderDropIllustration(): JSX.Element {
  const id = useId();
  return (
    <svg
      aria-hidden="true"
      width="48"
      height="40"
      viewBox="0 2 24 20"
      className="overflow-visible"
      style={{ filter: 'drop-shadow(var(--drop-shadow-md))' }}
    >
      <defs>
        <linearGradient id={`${id}-back`} y1="-45%" x2="0" y2="65%">
          <stop stopColor="var(--fg-emphasis)" />
          <stop offset="1" stopColor="var(--fg-quaternary)" />
        </linearGradient>
        <linearGradient id={`${id}-front`} x2="0" y2="1">
          <stop stopColor="var(--fg-quaternary)" stopOpacity="0" />
          <stop
            offset=".12"
            stopColor="var(--fg-quaternary)"
            stopOpacity=".06"
          />
          <stop
            offset=".94"
            stopColor="var(--fg-quaternary)"
            stopOpacity=".32"
          />
          <stop offset="1" stopColor="var(--fg-quaternary)" stopOpacity=".72" />
        </linearGradient>
        <path
          id={`${id}-lip`}
          d="M2.1 9.9Q2.04 8.4 3.54 8.4H20.46Q21.96 8.4 21.9 9.9L21.5 19.3Q21.43 21 19.73 21H4.27Q2.57 21 2.5 19.3Z"
        />
      </defs>
      <path
        d="M3 4.8Q3 3 4.8 3H9Q9.8 3 10.3 3.7L11.5 5.3Q12 6 12.8 6H19.2Q21 6 21 7.8V18H3Z"
        fill={`url(#${id}-back)`}
      />
      <g
        fill="var(--fg-emphasis)"
        stroke="var(--fg-tertiary)"
        strokeOpacity=".18"
        strokeWidth=".28"
      >
        <rect
          className="folder-drop-sheet-back"
          x="4"
          y="6.9"
          width="16"
          height="8"
          rx="1"
        />
        <rect
          className="folder-drop-sheet-front"
          x="4"
          y="7.6"
          width="16"
          height="8"
          rx="1"
        />
      </g>
      <g className="folder-drop-lip">
        <use href={`#${id}-lip`} fill="var(--fg-emphasis)" />
        <use
          href={`#${id}-lip`}
          fill={`url(#${id}-front)`}
          stroke="var(--fg-tertiary)"
          strokeOpacity=".24"
          strokeWidth=".35"
        />
      </g>
    </svg>
  );
}
