'use client';

import { useEffect, useRef, type JSX } from 'react';
import {
  serializeWorkspaceContext,
  type WorkspaceContext,
} from '@canopy/protocol/workspace-context';
import { Notice } from '@canopy/ui-shared';
import { buildOrganizationOptions } from '../code/shell/SidebarContextRow';

export function defaultOrganizationForContext(
  context: WorkspaceContext | undefined,
  eligible: readonly { readonly id: string }[],
): string | null {
  if (context === undefined) {
    return eligible.length === 1 ? (eligible[0]?.id ?? null) : null;
  }
  if (context.kind === 'personal') {
    return null;
  }
  const organizationId = context.organizationId.toLowerCase();
  return (
    eligible.find(
      (organization) => organization.id.toLowerCase() === organizationId,
    )?.id ?? null
  );
}

export function useContextRebind(
  context: WorkspaceContext | undefined,
  onRebind: (next: WorkspaceContext, previous: WorkspaceContext) => void,
  paused = false,
): void {
  const previousRef = useRef<WorkspaceContext | undefined>(context);
  const onRebindRef = useRef(onRebind);
  onRebindRef.current = onRebind;
  const key = context === undefined ? null : serializeWorkspaceContext(context);

  useEffect(() => {
    const previous = previousRef.current;
    if (context === undefined) {
      previousRef.current = undefined;
      return;
    }
    if (paused) return;
    previousRef.current = context;
    if (
      previous !== undefined &&
      serializeWorkspaceContext(previous) !== serializeWorkspaceContext(context)
    ) {
      onRebindRef.current(context, previous);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, paused]);
}

export function contextLabel(
  context: WorkspaceContext,
  organizations: readonly { readonly id: string; readonly name: string }[],
): string {
  if (context.kind === 'personal') {
    return 'Personal';
  }
  const organizationId = context.organizationId.toLowerCase();
  const option = buildOrganizationOptions(organizations).find(
    ({ organization }) => organization.id.toLowerCase() === organizationId,
  );
  if (!option) return 'the selected organization';
  return option.secondary
    ? `${option.organization.name} (${option.secondary})`
    : option.organization.name;
}

export interface ContextChangedNoticeProps {
  label: string;
  'data-testid'?: string;
}

export function ContextChangedNotice({
  label,
  'data-testid': testId,
}: ContextChangedNoticeProps): JSX.Element {
  return <Notice data-testid={testId}>{`Switched to ${label}.`}</Notice>;
}
