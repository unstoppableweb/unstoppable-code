'use client';

import { useState, type JSX } from 'react';
import {
  buildDesktopPrivacyOptInDeepLink,
  buildDesktopPrivacySettingsDeepLink,
  type DataSharingOptInFeature,
  type ViewerDataSharingStatus,
} from '@canopy/protocol';
import { DataSharingOptInCta } from '@canopy/ui-shared/components/DataSharingOptInCta';
import {
  DATA_SHARING_OPT_IN_SCOPES,
  type DataSharingScopeKey,
} from '@canopy/ui-shared/lib/data-sharing-features';
import { useSettingsBrand } from '../host';
import { useOrganizationSettingsSlots } from './organization-settings-slots';
import {
  useDataSharingOptInDismissal,
  type DataSharingOptInDismissalStore,
} from './data-sharing-opt-in-dismissal';
import type { ViewerDataSharingLoadState } from './use-viewer-data-sharing';

export type WebDataSharingOptInResolution =
  | { kind: 'none' }
  | { kind: 'managed' }
  | {
      kind: 'offer';
      allowedScopes: readonly DataSharingScopeKey[];
      skippedScopes: readonly DataSharingScopeKey[];
    };

export function resolveWebDataSharingOptIn(
  feature: DataSharingOptInFeature,
  status: ViewerDataSharingStatus,
): WebDataSharingOptInResolution {
  if (status.scopes.metadata === 'prohibited') {
    return { kind: 'managed' };
  }
  const required = DATA_SHARING_OPT_IN_SCOPES[feature];
  const allowedScopes = required.filter(
    (scope) => status.scopes[scope] !== 'prohibited',
  );
  const skippedScopes = required.filter(
    (scope) => status.scopes[scope] === 'prohibited',
  );
  const hasUnsharedScope = allowedScopes.some(
    (scope) => status.scopes[scope] !== 'shared',
  );
  if (!hasUnsharedScope) {
    return { kind: 'none' };
  }
  return { kind: 'offer', allowedScopes, skippedScopes };
}

interface DeepLinks {
  href: string;
  fallbackHref: string;
}

function buildDeepLinks(
  scheme: string,
  feature: DataSharingOptInFeature,
  organizationId: string,
): DeepLinks | null {
  try {
    return {
      href: buildDesktopPrivacyOptInDeepLink(scheme, {
        feature,
        organizationId,
      }),
      fallbackHref: buildDesktopPrivacySettingsDeepLink(scheme),
    };
  } catch {
    return null;
  }
}

export interface WebDataSharingOptInProps {
  feature: DataSharingOptInFeature;
  orgId: string;
  organizationName: string;
  mobileBrowser: boolean;
  sharing: ViewerDataSharingLoadState;
  className?: string;
  dismissalStore?: DataSharingOptInDismissalStore;
}

export function WebDataSharingOptIn({
  sharing,
  feature,
  ...rest
}: WebDataSharingOptInProps): JSX.Element | null {
  if (sharing.state !== 'ready') {
    return null;
  }
  const resolution = resolveWebDataSharingOptIn(feature, sharing.status);
  if (resolution.kind === 'none') {
    return null;
  }
  if (resolution.kind === 'managed') {
    return <ManagedHint feature={feature} {...rest} />;
  }
  return (
    <OfferHint
      key={`${sharing.status.viewerUserId}:${rest.orgId}:${feature}`}
      feature={feature}
      viewerUserId={sharing.status.viewerUserId}
      allowedScopes={resolution.allowedScopes}
      skippedScopes={resolution.skippedScopes}
      {...rest}
    />
  );
}

export function OrganizationDataSharingOptIn(
  props: WebDataSharingOptInProps,
): JSX.Element | null {
  const { DataSharingOptIn } = useOrganizationSettingsSlots();
  if (DataSharingOptIn === undefined) {
    return <WebDataSharingOptIn {...props} />;
  }
  return (
    <DataSharingOptIn
      feature={props.feature}
      organizationId={props.orgId}
      className={props.className}
    />
  );
}

type HintProps = Omit<WebDataSharingOptInProps, 'sharing'>;

function ManagedHint({
  feature,
  organizationName,
  className,
}: HintProps): JSX.Element {
  const brand = useSettingsBrand();
  return (
    <DataSharingOptInCta
      state="managed"
      feature={feature}
      organizationName={organizationName}
      productName={brand.displayName}
      className={className}
    />
  );
}

interface OfferHintProps extends HintProps {
  viewerUserId: string;
  allowedScopes: readonly DataSharingScopeKey[];
  skippedScopes: readonly DataSharingScopeKey[];
}

function OfferHint({
  feature,
  orgId,
  organizationName,
  mobileBrowser,
  className,
  dismissalStore,
  viewerUserId,
  allowedScopes,
  skippedScopes,
}: OfferHintProps): JSX.Element | null {
  const brand = useSettingsBrand();
  const { dismissed, dismiss } = useDataSharingOptInDismissal(
    { viewerUserId, organizationId: orgId, feature },
    dismissalStore,
  );
  const [awaitingDesktop, setAwaitingDesktop] = useState(false);
  const links = mobileBrowser
    ? null
    : buildDeepLinks(brand.internalName, feature, orgId);

  if (awaitingDesktop && links !== null) {
    return (
      <DataSharingOptInCta
        state="awaiting-desktop"
        feature={feature}
        organizationName={organizationName}
        productName={brand.displayName}
        fallbackHref={links.fallbackHref}
        className={className}
      />
    );
  }
  if (dismissed || (!mobileBrowser && links === null)) {
    return null;
  }
  return (
    <DataSharingOptInCta
      state="offer"
      feature={feature}
      organizationName={organizationName}
      productName={brand.displayName}
      className={className}
      summary={{ allowedScopes, skippedScopes }}
      action={
        links === null
          ? { kind: 'mobile' }
          : {
              kind: 'web',
              href: links.href,
              fallbackHref: links.fallbackHref,
              onActivate: (): void => setAwaitingDesktop(true),
            }
      }
      onDismiss={dismiss}
    />
  );
}
