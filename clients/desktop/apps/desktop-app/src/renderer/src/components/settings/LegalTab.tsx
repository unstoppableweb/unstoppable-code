import type { JSX } from 'react';
import {
  SettingsButtonRow,
  SettingsMarkLabel,
  Stack,
} from '@canopy/ui-shared/components';
import { DocumentIcon, PrivacyIcon } from '@canopy/ui-shared/icons/AppIcons';
import { useCanopyLegalUrls } from '@/hooks/useCanopyLegalUrls';
import { brandText } from '@/lib/brand';
import { SettingsGroup, SettingsSection } from './SettingsLayout';

const TRADEMARK_NOTICES = [
  'OpenAI, ChatGPT, GPT, Codex, and related marks are trademarks of OpenAI.',
  'Anthropic, Claude, and related marks are trademarks of Anthropic, PBC.',
  'GitHub, the GitHub logo, Invertocat, and Octocat are trademarks of GitHub, Inc.',
  'Ollama and related marks are trademarks of their respective owners.',
].join(' ');

function openExternal(url: string): void {
  void window.api.browser.openExternal({ url });
}

/**
 * The legal part of the About page. A box holds only what a person can act
 * on: the links to the Terms of Service and the Privacy Policy on the
 * website this build talks to (the same links the first-run screen shows),
 * left out while that address is unknown, as in a local-only build. Each
 * link's mark names the document (a page for the terms, the Privacy shield
 * of Settings' nav for the policy); the row's trailing says it opens. The
 * notices themselves (third-party marks, open source) are reading matter, so
 * they are plain text under their headings, outside any box, and they sit
 * back: the headings in the secondary ink and the text in the tertiary, a
 * step quieter than a settings section (Daniil, 2026-11-26). The `legal`
 * section opens this page.
 */
export function LegalNoticesSections(): JSX.Element {
  const appName = brandText.appName;
  const { termsUrl, privacyUrl } = useCanopyLegalUrls();
  return (
    <>
      {(termsUrl || privacyUrl) && (
        <SettingsSection title="Legal" dataTestId="settings-legal-links">
          <SettingsGroup>
            {termsUrl && (
              <SettingsButtonRow
                label={
                  <SettingsMarkLabel
                    mark={<DocumentIcon size="md" className="shrink-0" />}
                    title="Terms of Service"
                  />
                }
                trailing="open"
                data-testid="settings-legal-terms"
                onClick={(): void => openExternal(termsUrl)}
              />
            )}
            {privacyUrl && (
              <SettingsButtonRow
                label={
                  <SettingsMarkLabel
                    mark={<PrivacyIcon size="md" className="shrink-0" />}
                    title="Privacy Policy"
                  />
                }
                trailing="open"
                data-testid="settings-legal-privacy"
                onClick={(): void => openExternal(privacyUrl)}
              />
            )}
          </SettingsGroup>
        </SettingsSection>
      )}

      <SettingsSection
        title={<span className="fg-secondary">Third-party marks</span>}
        dataTestId="settings-legal-notices-section"
        description={
          <div className="fg-tertiary">
            <Stack gap="inline">
              <p>
                {appName} is an independent application and is not affiliated
                with, endorsed by, sponsored by, or approved by OpenAI,
                Anthropic, GitHub, Ollama, or other third-party providers
                referenced in the app.
              </p>
              <p>
                Third-party names, logos, trademarks, and brands are the
                property of their respective owners. They are used only to
                identify the services, tools, models, integrations, or
                dependencies that {appName} can work with.
              </p>
              <p>{TRADEMARK_NOTICES}</p>
            </Stack>
          </div>
        }
      />

      <SettingsSection
        title={<span className="fg-secondary">Open source notices</span>}
        dataTestId="settings-open-source-notices-section"
        description={
          <div className="fg-tertiary">
            <Stack gap="inline">
              <p>
                {appName} includes third-party open source software and bundled
                command line tools. Their license terms remain governed by the
                licenses and notices published by their respective projects and
                distributors.
              </p>
              <p>
                Third-party license notices are included in
                THIRD_PARTY_NOTICES.txt, distributed alongside the application
                resources.
              </p>
            </Stack>
          </div>
        }
      />
    </>
  );
}
