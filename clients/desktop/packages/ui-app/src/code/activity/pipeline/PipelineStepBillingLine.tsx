'use client';

import type { JSX } from 'react';
import { AI_CREDITS_LABEL } from '@canopy/ui-shared';
import { CoinsIcon } from '@canopy/ui-shared/icons/AppIcons';

export type PipelineStepBillingRoute =
  | 'ai_credits'
  | 'model_gateway'
  | 'account_proxy';

export type PipelineStepBillingOwnerKind = 'personal' | 'organization';

export interface PipelineStepBillingLineProps {
  readonly route: PipelineStepBillingRoute | undefined;
  readonly ownerKind: PipelineStepBillingOwnerKind | undefined;
}

export function PipelineStepBillingLine({
  route,
  ownerKind,
}: PipelineStepBillingLineProps): JSX.Element | null {
  if (route !== 'ai_credits') return null;
  const label =
    ownerKind === 'personal'
      ? `Ran on your personal ${AI_CREDITS_LABEL}`
      : `Ran on ${AI_CREDITS_LABEL}`;
  return (
    <p
      className="flex items-center gap-1 text-2xs fg-secondary"
      data-testid="pipeline-step-billing-line"
    >
      <CoinsIcon size="xs" aria-hidden="true" className="shrink-0" />
      <span>{label}</span>
    </p>
  );
}
