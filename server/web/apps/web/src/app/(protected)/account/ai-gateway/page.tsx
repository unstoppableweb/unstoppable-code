import { redirect } from 'next/navigation';
import type { JSX } from 'react';
import { AccountAiGatewayPage as SharedAccountAiGatewayPage } from '@canopy/ui-app/settings/ai-gateway/AccountAiGatewayPage';
import { loadSettingsNavViewer } from '@/lib/settings-nav/load-organization-settings-nav-model';
import { readAiGatewayPageData } from '@/lib/model-gateway/page-data';
import { TeamServiceError } from '@/lib/teams/team-permissions';

export default async function AccountAiGatewayPage(): Promise<JSX.Element> {
  const user = await loadSettingsNavViewer();
  if (user === null) redirect('/login');

  let page: Awaited<ReturnType<typeof readAiGatewayPageData>>;
  try {
    page = await readAiGatewayPageData(user, {
      scope: 'account',
      page: 'ai-gateway',
    });
  } catch (error) {
    if (error instanceof TeamServiceError) redirect('/account');
    throw error;
  }
  if (page.kind !== 'account.ai-gateway') redirect('/account');

  return (
    <SharedAccountAiGatewayPage
      route={{ scope: 'account', page: 'ai-gateway' }}
      page={page}
    />
  );
}
