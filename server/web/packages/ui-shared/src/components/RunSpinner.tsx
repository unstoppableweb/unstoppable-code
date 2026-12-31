'use client';

import type { JSX } from 'react';
import { CometSpinner } from '../primitives/CometSpinner';

interface RunSpinnerProps {
  className?: string;
}

export function RunSpinner({ className = '' }: RunSpinnerProps): JSX.Element {
  return <CometSpinner className={className} sizePx={10} ariaLabel="Running" />;
}
