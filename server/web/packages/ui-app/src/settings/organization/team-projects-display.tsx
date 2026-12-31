'use client';

import type { JSX } from 'react';
import { GitIcon } from '@canopy/ui-shared/icons/AppIcons';
import { useSettingsPrivacy } from '../host';

export function matchesProjectSearch(
  query: string,
  names: ReadonlyArray<string | null | undefined>,
): boolean {
  const needle = query.trim().toLocaleLowerCase();
  if (needle === '') return true;
  return names.some(
    (name): boolean =>
      typeof name === 'string' && name.toLocaleLowerCase().includes(needle),
  );
}

interface RepositoryLabelProps {
  owner: string;
  name: string;
  'data-testid'?: string;
}

export function RepositoryLabel({
  owner,
  name,
  'data-testid': testId,
}: RepositoryLabelProps): JSX.Element {
  const { blockClassName } = useSettingsPrivacy();
  return (
    <span
      data-testid={testId}
      className="inline-flex min-w-0 items-center gap-1.5 font-mono text-xs fg-tertiary"
    >
      <GitIcon size={12} aria-hidden="true" className="shrink-0" />
      <span
        className={
          blockClassName === '' ? 'truncate' : `truncate ${blockClassName}`
        }
      >
        {owner}/{name}
      </span>
    </span>
  );
}
