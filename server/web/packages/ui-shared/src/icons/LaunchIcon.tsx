import type { JSX } from 'react';
import { AppIconBase } from './AppIconBase';
import { DEFAULT_ICON_SIZE, ICON_SIZE_PX } from './icon-size';

// Central IconPlayCircle, round outlined, radius 3, stroke 2.
export function LaunchIcon(): JSX.Element {
  return (
    <AppIconBase size={ICON_SIZE_PX[DEFAULT_ICON_SIZE]} fill="none">
      <path
        d="M10 14.804V9.19617C10 8.79446 10.4498 8.55675 10.7817 8.78305L14.8941 11.587C15.1852 11.7855 15.1852 12.2147 14.8941 12.4132L10.7817 15.2171C10.4498 15.4434 10 15.2057 10 14.804Z"
        fill="currentColor"
      />
      <circle cx="12" cy="12" r="9" stroke="currentColor" strokeWidth="2" />
    </AppIconBase>
  );
}
