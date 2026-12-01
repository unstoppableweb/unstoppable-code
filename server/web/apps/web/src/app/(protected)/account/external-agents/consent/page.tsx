import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import type { JSX, ReactNode } from 'react';
import { ConsentForm } from './consent-form';
import { ConsentErrorState, ConsentUnavailableState } from './consent-states';
import { CONSENT_PATH } from './consent-types';
import type { DesktopListState } from '@canopy/ui-app/external-agents/external-agents-parts';
import {
  buildConsentViewModel,
  consentOrganizationViews,
} from './consent-view-model';
import { requireConsentAccess } from '@/lib/oauth-server/consent-guard';
import {
  authorizationRequestContext,
  validateAuthorizationRequest,
} from '@/lib/oauth-server/authorization-request';
import {
  consentSnapshotFor,
  sealConsentSnapshot,
} from '@/lib/oauth-server/consent-envelope';
import { readExternalAgentAccess } from '@/lib/oauth-server/organization-inclusions';
import { getBrandForCurrentRequest } from '@/lib/brand';
import { prisma } from '@/lib/prisma';
import { listOrganizationsForUser } from '@/lib/teams/team-service';
import { listExternalAgentDesktops } from '@/lib/external-agents/desktops';
import { Heading } from '@canopy/ui-shared/primitives/Heading';

export const metadata: Metadata = { title: 'Connect an agent' };

type ConsentPageProps = {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

function authorizationParams(
  search: Record<string, string | string[] | undefined>,
): URLSearchParams {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(search)) {
    if (Array.isArray(value)) {
      for (const item of value) params.append(key, item);
    } else if (value !== undefined) {
      params.append(key, value);
    }
  }
  return params;
}

/** The error and try-again states carry the page's only heading. */
function ConsentStatePage({ children }: { children: ReactNode }): JSX.Element {
  return (
    <div className="flex flex-col gap-4">
      <Heading level={1} variant="page">
        Connect an agent
      </Heading>
      {children}
    </div>
  );
}

export default async function ConsentPage({
  searchParams,
}: ConsentPageProps): Promise<JSX.Element> {
  const params = authorizationParams(await searchParams);
  const query = params.toString();
  const requestHeaders = await headers();
  const currentPath =
    requestHeaders.get('x-canopy-pathname') ??
    (query ? `${CONSENT_PATH}?${query}` : CONSENT_PATH);
  const access = await requireConsentAccess({
    requestHeaders,
    currentPath,
  });
  const outcome = await validateAuthorizationRequest(
    params,
    access.identity,
    authorizationRequestContext(requestHeaders),
  );

  if (!outcome.ok) {
    if (outcome.delivery === 'redirect') redirect(outcome.location);
    if (outcome.delivery === 'page') {
      return (
        <ConsentStatePage>
          <ConsentErrorState reason={outcome.reason} />
        </ConsentStatePage>
      );
    }
    return (
      <ConsentStatePage>
        <ConsentUnavailableState />
      </ConsentStatePage>
    );
  }

  const now = new Date();
  const snapshot = sealConsentSnapshot(
    consentSnapshotFor(outcome.request, {
      query,
      userExternalId: access.user.externalId,
      sessionHash: access.sessionHash,
      now,
    }),
  );
  const desktopListPromise: Promise<DesktopListState> =
    outcome.request.server === 'tasks' && access.remoteControlEnabled
      ? listExternalAgentDesktops(access.user.id).then(
          (result): DesktopListState => ({
            status: 'ready',
            desktops: result.desktops,
          }),
          // The selector shows its "Couldn’t load" row; the page still renders.
          (): DesktopListState => ({ status: 'problem' }),
        )
      : Promise.resolve<DesktopListState>({
          status: 'ready',
          desktops: [],
        });
  const [brand, memberships, desktops] = await Promise.all([
    getBrandForCurrentRequest(),
    outcome.request.server === 'account'
      ? listOrganizationsForUser({ id: access.user.id })
      : Promise.resolve([]),
    desktopListPromise,
  ]);
  const externalAgentAccess =
    outcome.request.server === 'account' && memberships.length > 0
      ? await readExternalAgentAccess(
          prisma,
          memberships.map((membership) => membership.id),
        )
      : new Map<string, 'allowed' | 'read_only' | 'not_allowed'>();
  const vm = buildConsentViewModel({
    request: outcome.request,
    snapshot,
    productName: brand.displayName,
    signedInAs: access.user.email,
    organizations: consentOrganizationViews(
      memberships,
      access.user.personalOrganizationExternalId,
      externalAgentAccess,
    ),
    remoteControlEnabled: access.remoteControlEnabled,
    desktops,
  });

  return <ConsentForm vm={vm} />;
}
