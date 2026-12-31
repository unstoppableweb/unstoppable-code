import type { JSX, ReactNode } from 'react';
import { IssueReferenceRegistryProvider } from '@canopy/ui-app';
import { useDesktopIssueReferenceRegistry } from '@/lib/desktopIssueReferenceRegistry';

export function DesktopIssueReferenceRegistryProvider({
  children,
}: {
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <IssueReferenceRegistryProvider
      registry={useDesktopIssueReferenceRegistry()}
    >
      {children}
    </IssueReferenceRegistryProvider>
  );
}
