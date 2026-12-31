'use client';

import { Component, type ReactNode } from 'react';
import { recordReportUnavailable } from '@canopy/ui-shared/lib';

export class ReportActionBoundary extends Component<
  {
    readonly children: ReactNode;
    readonly fallback?: ReactNode;
    readonly referenceId?: string;
  },
  { readonly failed: boolean }
> {
  override state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  override componentDidCatch(): void {
    recordReportUnavailable(this.props.referenceId);
  }

  override render(): ReactNode {
    return this.state.failed
      ? (this.props.fallback ?? null)
      : this.props.children;
  }
}
