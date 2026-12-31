import type { JSX, ReactNode } from 'react';
import { LoadingSpinner } from './LoadingSpinner';

export type BusyLayersPresentation = 'app' | 'share-lander';

const LAYER_CLASS_NAMES: Record<BusyLayersPresentation, string> = {
  app: 'col-start-1 row-start-1 inline-flex min-w-0 items-center justify-center gap-1.5',
  'share-lander':
    'col-start-1 row-start-1 inline-flex min-w-0 items-center justify-center gap-2',
};

const SPINNER_SPACER_CLASS_NAME = 'inline-block size-2.5 shrink-0';

function plainText(label: ReactNode): string | null {
  if (typeof label === 'string' || typeof label === 'number') {
    return String(label);
  }
  if (!Array.isArray(label)) return null;
  let text = '';
  for (const part of label) {
    if (typeof part !== 'string' && typeof part !== 'number') return null;
    text += String(part);
  }
  return text;
}

export function ReservedLabel({
  label,
}: {
  readonly label: ReactNode;
}): JSX.Element {
  const text = plainText(label);
  if (text !== null) {
    return (
      <span
        aria-hidden="true"
        data-reserved-label={text}
        className="canopy-reserved-label whitespace-pre"
      />
    );
  }
  return <span aria-hidden="true">{label}</span>;
}

export function BusyLayers({
  busy,
  busyLabel,
  spinnerOnly = false,
  leading,
  spinnerTestId,
  presentation = 'app',
  children,
}: {
  readonly busy: boolean;
  readonly busyLabel?: ReactNode;
  readonly spinnerOnly?: boolean;
  readonly leading?: ReactNode;
  readonly spinnerTestId?: string;
  readonly presentation?: BusyLayersPresentation;
  readonly children: ReactNode;
}): JSX.Element {
  const layerClassName = LAYER_CLASS_NAMES[presentation];
  return (
    <span className="grid min-w-0">
      <span
        aria-hidden={busy ? true : undefined}
        className={`${layerClassName} ${busy ? 'invisible' : ''}`}
        data-busy-layer="rest"
      >
        {leading}
        {busy ? <ReservedLabel label={children} /> : children}
      </span>
      <span
        aria-hidden={busy ? undefined : true}
        className={`${layerClassName} ${busy ? '' : 'invisible'}`}
        data-busy-layer="busy"
      >
        {busy ? (
          <LoadingSpinner
            className="shrink-0"
            dataTestId={spinnerTestId}
            decorative
          />
        ) : (
          <span className={SPINNER_SPACER_CLASS_NAME} />
        )}
        {spinnerOnly ? (
          busy ? (
            <span className="sr-only">{busyLabel ?? children}</span>
          ) : null
        ) : busy ? (
          (busyLabel ?? children)
        ) : (
          <ReservedLabel label={busyLabel ?? children} />
        )}
      </span>
    </span>
  );
}
