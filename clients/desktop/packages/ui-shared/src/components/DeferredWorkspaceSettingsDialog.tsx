'use client';

import { lazy, Suspense, type JSX } from 'react';
import type { WorkspaceSettingsDialogProps } from './WorkspaceSettingsDialog';

const LazyWorkspaceSettingsDialog = lazy(() =>
  import('./WorkspaceSettingsDialog').then((module) => ({
    default: module.WorkspaceSettingsDialog,
  })),
);

export function DeferredWorkspaceSettingsDialog(
  props: WorkspaceSettingsDialogProps,
): JSX.Element {
  return (
    <Suspense fallback={null}>
      <LazyWorkspaceSettingsDialog {...props} />
    </Suspense>
  );
}
