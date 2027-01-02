import { useEffect, useRef, type JSX, type ReactNode } from 'react';
import { Button } from '../primitives/Button';
import { Inline } from '../primitives/Stack';
import { Surface } from '../primitives/Surface';

export interface RunConfirmationCardProps {
  prompt: ReactNode;
  details: ReactNode;
  onConfirm: () => void;
  onCancel: () => void;
  confirmLabel?: string;
  cancelLabel?: string;
}

export function RunConfirmationCard({
  prompt,
  details,
  onConfirm,
  onCancel,
  confirmLabel = 'Run',
  cancelLabel = 'Cancel',
}: RunConfirmationCardProps): JSX.Element {
  const cancelRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    cancelRef.current?.focus({ preventScroll: true });
  }, []);
  return (
    <Surface
      variant="subtle"
      padding="tight"
      gap="inline"
      onKeyDown={(event): void => {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        event.stopPropagation();
        onCancel();
      }}
    >
      <p className="text-xs text-pretty fg-primary">{prompt}</p>
      {details === undefined || details === null ? null : <div>{details}</div>}
      <Inline gap="inline" justify="end">
        <Button ref={cancelRef} size="compact" onClick={onCancel}>
          {cancelLabel}
        </Button>
        <Button variant="primary" size="compact" onClick={onConfirm}>
          {confirmLabel}
        </Button>
      </Inline>
    </Surface>
  );
}
