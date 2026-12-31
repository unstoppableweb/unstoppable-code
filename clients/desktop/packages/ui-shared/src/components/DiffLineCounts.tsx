import type { JSX } from 'react';

export interface DiffLineCountsProps {
  insertions?: number;
  deletions?: number;
  size?: 'default' | 'compact';
  className?: string;
  tone?: 'default' | 'strong';
}

export function DiffLineCounts({
  insertions,
  deletions,
  size = 'default',
  className = '',
  tone = 'default',
}: DiffLineCountsProps): JSX.Element {
  const sizeClass = size === 'compact' ? 'text-3xs' : 'text-2xs';
  const addClass = tone === 'strong' ? 'fg-success-strong' : 'fg-success';
  const delClass =
    tone === 'strong' ? 'fg-destructive-strong' : 'fg-destructive';
  return (
    <>
      {insertions !== undefined && insertions > 0 && (
        <span className={`${sizeClass} ${addClass} ${className}`}>
          +{insertions}
        </span>
      )}
      {deletions !== undefined && deletions > 0 && (
        <span className={`${sizeClass} ${delClass} ${className}`}>
          -{deletions}
        </span>
      )}
    </>
  );
}
