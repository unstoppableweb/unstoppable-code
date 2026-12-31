'use client';

import type { JSX } from 'react';
import {
  Button,
  SettingsRowsGroup,
  SettingsRowsRow,
  SettingsRowsSection,
} from '@canopy/ui-shared/components';
import { useSettingsNavigation } from '../host';

/**
 * Connections' route to GitHub, which moved to the Git page. Shipped
 * desktops still open `/account/integrations` to link GitHub ("Continue in
 * browser", review approvals' Link GitHub), so the page keeps one row that
 * says where it went.
 */
export function GitHubOnGitPageSection(): JSX.Element {
  const navigation = useSettingsNavigation();
  return (
    <SettingsRowsSection title="GitHub" dataTestId="connections-github-moved">
      <SettingsRowsGroup>
        <SettingsRowsRow
          label="GitHub account"
          description="Link GitHub and set up AI review approvals on the Git page."
          control={
            <Button
              size="compact"
              variant="secondary"
              onClick={() =>
                navigation.navigate({ scope: 'account', page: 'git' })
              }
              data-testid="connections-open-git"
            >
              Open Git
            </Button>
          }
        />
      </SettingsRowsGroup>
    </SettingsRowsSection>
  );
}
