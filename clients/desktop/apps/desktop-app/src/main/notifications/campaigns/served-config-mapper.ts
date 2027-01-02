import {
  ACTIVATION_CAMPAIGN_IDS,
  type ActivationCampaignId,
  type CampaignDestination,
  type NavigationPage,
  type SettingsSection,
} from '@canopy/desktop-shared/types';
import {
  CAMPAIGN_COPY_TOKENS,
  SERVED_CAMPAIGN_PAGES,
  SERVED_CAMPAIGN_SETTINGS_SECTIONS,
  type ServedCampaign,
  type ServedCampaignConfig,
  type ServedCampaignDestination,
} from '@canopy/protocol/notification-campaigns';
import { BRAND } from '@canopy/brand/current';
import type { CampaignDefinition, CampaignVariant } from './campaign-config';

const ALLOWED_PAGES: ReadonlySet<string> = new Set<NavigationPage>(
  SERVED_CAMPAIGN_PAGES,
);

const ALLOWED_SETTINGS_SECTIONS: ReadonlySet<string> = new Set<SettingsSection>(
  SERVED_CAMPAIGN_SETTINGS_SECTIONS,
);

function isAllowedPage(value: string): value is NavigationPage {
  return ALLOWED_PAGES.has(value);
}

function isAllowedSection(value: string): value is SettingsSection {
  return ALLOWED_SETTINGS_SECTIONS.has(value);
}

function mapDestination(
  destination: ServedCampaignDestination,
): CampaignDestination | null {
  switch (destination.kind) {
    case 'page':
      return isAllowedPage(destination.page)
        ? { kind: 'page', page: destination.page }
        : null;
    case 'settings':
      return isAllowedSection(destination.section)
        ? { kind: 'settings', section: destination.section }
        : null;
    case 'canopy-portal':
      return { kind: 'canopy-portal' };
    case 'add-workspace':
      return { kind: 'add-workspace' };
  }
}

const TOKEN_VALUES: Readonly<Record<string, () => string>> = {
  '{appName}': () => BRAND.displayName,
};

export function renderCampaignCopy(text: string): string {
  let rendered = text;
  for (const token of CAMPAIGN_COPY_TOKENS) {
    const resolve = TOKEN_VALUES[token];
    if (resolve === undefined) continue;
    rendered = rendered.split(token).join(resolve());
  }
  return rendered;
}

function isKnownCampaignId(value: string): value is ActivationCampaignId {
  return (ACTIVATION_CAMPAIGN_IDS as readonly string[]).includes(value);
}

function mapCampaign(served: ServedCampaign): CampaignDefinition | null {
  if (!isKnownCampaignId(served.id)) return null;

  const entries: [string, CampaignVariant][] = [];
  for (const [key, variant] of Object.entries(served.variants)) {
    const destination = mapDestination(variant.destination);
    if (destination === null) return null;
    entries.push([
      key,
      {
        title: renderCampaignCopy(variant.title),
        body: renderCampaignCopy(variant.body),
        destination,
      },
    ]);
  }
  const variants: Record<string, CampaignVariant> = Object.fromEntries(entries);
  return {
    id: served.id,
    anchor: served.anchor,
    offsetMs: served.offsetMs,
    maxLatenessMs: served.maxLatenessMs,
    variants,
  };
}

export function mapServedCampaigns(
  config: ServedCampaignConfig,
): CampaignDefinition[] | null {
  const mapped: CampaignDefinition[] = [];
  for (const served of config.campaigns) {
    const campaign = mapCampaign(served);
    if (campaign === null) return null;
    mapped.push(campaign);
  }
  return mapped;
}
