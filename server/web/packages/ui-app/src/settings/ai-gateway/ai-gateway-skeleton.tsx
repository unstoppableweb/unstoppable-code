'use client';

import type { JSX, ReactNode } from 'react';
import {
  CenteredLoadingSpinner,
  ToggleSwitch,
} from '@canopy/ui-shared/components';
import {
  SETTINGS_CARD_CLASS,
  SETTINGS_CARD_GROUP_CLASS,
  SETTINGS_CARD_ROW_CLASS,
} from '@canopy/ui-shared/components/settings/SettingsCard';
import { SettingsLink } from '../host/settings-host';
import { organizationSettingsSubtabHref } from '../navigation/organization-nav-items';

export function OrganizationAiGatewayLoading(): JSX.Element {
  return <CenteredLoadingSpinner />;
}

const AI_GATEWAY_REQUIREMENT_LABEL =
  'Require members to use only the AI gateway';

interface AiGatewayRequirementSwitchProps {
  readonly checked: boolean;
  readonly busy: boolean;
  readonly disabled: boolean;
  readonly onChange: (next: boolean) => void;
  readonly dataTestId?: string;
}

export function AiGatewayRequirementCard({
  organizationId,
  banner,
  testId,
  toggle,
}: {
  readonly organizationId: string;
  readonly banner?: ReactNode;
  readonly testId?: string;
  readonly toggle: AiGatewayRequirementSwitchProps;
}): JSX.Element {
  return (
    <section className={SETTINGS_CARD_CLASS} data-testid={testId}>
      {banner}
      <div className={SETTINGS_CARD_GROUP_CLASS}>
        <div className={SETTINGS_CARD_ROW_CLASS}>
          <div className="flex min-w-0 flex-col gap-0.5">
            <span className="text-s font-medium fg-primary">
              {AI_GATEWAY_REQUIREMENT_LABEL}
            </span>
            <SettingsLink
              href={organizationSettingsSubtabHref(
                organizationId,
                'ai-gateway',
              )}
              className="w-fit text-xs fg-accent underline"
              data-testid="team-ai-gateway-manage-link"
            >
              Manage AI gateway
            </SettingsLink>
          </div>
          <ToggleSwitch label={AI_GATEWAY_REQUIREMENT_LABEL} {...toggle} />
        </div>
      </div>
    </section>
  );
}

const noop = (): void => undefined;

export function AiGatewayRequirementCardSkeleton({
  organizationId,
}: {
  readonly organizationId: string;
}): JSX.Element {
  return (
    <AiGatewayRequirementCard
      organizationId={organizationId}
      toggle={{ checked: false, busy: true, disabled: true, onChange: noop }}
    />
  );
}
