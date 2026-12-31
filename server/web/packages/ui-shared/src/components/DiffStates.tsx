'use client';

import type { JSX, ReactNode } from 'react';
import { Notice } from '../primitives/Notice';

export type DiffBoundKind = 'oversized' | 'truncated';

const DIFF_BOUND_COPY: Record<DiffBoundKind, string> = {
  oversized: 'This diff is too large to show in full. Showing the beginning.',
  truncated: 'Not every changed file is listed.',
};

export interface DiffBoundNoticeProps {
  readonly kind: DiffBoundKind;
  readonly className?: string;
}

export function DiffBoundNotice({
  kind,
  className = '',
}: DiffBoundNoticeProps): JSX.Element {
  return (
    <Notice
      intent="neutral"
      role="none"
      className={className}
      data-testid={`diff-viewer-notice-${kind}`}
    >
      {DIFF_BOUND_COPY[kind]}
    </Notice>
  );
}

export interface DiffBinaryStateProps {
  readonly className?: string;
}

export function DiffBinaryState({
  className = '',
}: DiffBinaryStateProps): JSX.Element {
  return (
    <div
      className={`flex min-h-0 flex-1 items-center justify-center px-6 text-s fg-secondary ${className}`}
      data-testid="diff-viewer-notice-binary"
    >
      Binary file. There is no text diff to show.
    </div>
  );
}

export interface DiffTurnUnavailableStateProps {
  readonly action?: ReactNode;
  readonly className?: string;
}

export function DiffTurnUnavailableState({
  action,
  className = '',
}: DiffTurnUnavailableStateProps): JSX.Element {
  return (
    <div
      className={`flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-6 text-center text-s fg-secondary ${className}`}
      data-testid="diff-viewer-notice-turn-unavailable"
    >
      <p>{"This turn's changes weren't saved, so they can't be shown."}</p>
      {action}
    </div>
  );
}
