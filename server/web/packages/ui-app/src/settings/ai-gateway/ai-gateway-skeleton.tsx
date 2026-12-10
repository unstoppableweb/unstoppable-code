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

/**
 * Loading states for the organization's AI gateway page, and its Policies
 * row for the loaded card and its loading state alike. Light so the
 * organization Settings route skeleton can draw them before the page's
 * sections load.
 */

/**
 * The AI gateway page while its configuration loads. A spinner, not a
 * skeleton: the page is the setup flow or the configured editor, two
 * different shapes, and nothing loaded before the configuration says which.
 */
export function OrganizationAiGatewayLoading(): JSX.Element {
  return <CenteredLoadingSpinner />;
}

const AI_GATEWAY_REQUIREMENT_LABEL =
  'Require members to use only the AI gateway';

interface AiGatewayRequirementSwitchProps {
  readonly checked: boolean;
  /** Set while the policy has not been read yet. */
  readonly busy: boolean;
  readonly disabled: boolean;
  readonly onChange: (next: boolean) => void;
  readonly dataTestId?: string;
}

/**
 * Policies' gateway row: whether members may use only the organization's
 * gateway, with a link to the AI gateway page. The loaded card draws it at
 * once with a busy switch while the policy loads, so the route skeleton
 * draws the same.
 */
export function AiGatewayRequirementCard({
  organizationId,
  banner,
  testId,
  toggle,
}: {
  readonly organizationId: string;
  /** An error banner above the row. */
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

/** The Policies gateway row before the page loads: busy until it reads. */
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
