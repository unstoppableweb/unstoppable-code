import type { JSX } from 'react';
import { REPLAY_BLOCK_CLASS } from '../lib/replay-privacy';

export function formatPairingCode(code: string): string {
  const digits = code.replace(/\s+/g, '');
  if (digits.length !== 6) return digits;
  return `${digits.slice(0, 3)} ${digits.slice(3)}`;
}

export type RemoteControlPairingCodeSize = 'hero' | 'inline';

const SIZE_CLASS_NAMES: Record<RemoteControlPairingCodeSize, string> = {
  hero: 'text-center font-mono text-3xl font-medium tabular-nums fg-primary',
  inline: 'font-mono text-xl font-semibold fg-primary',
};

export interface RemoteControlPairingCodeProps {
  readonly code: string;
  readonly size: RemoteControlPairingCodeSize;
  readonly 'data-testid'?: string;
}

export function RemoteControlPairingCode({
  code,
  size,
  'data-testid': dataTestId,
}: RemoteControlPairingCodeProps): JSX.Element {
  return (
    <p className={`${REPLAY_BLOCK_CLASS} ${SIZE_CLASS_NAMES[size]}`}>
      <span aria-hidden="true" data-testid={dataTestId}>
        {formatPairingCode(code)}
      </span>
      <span className="sr-only">{`Pairing code ${code.split('').join(' ')}`}</span>
    </p>
  );
}
