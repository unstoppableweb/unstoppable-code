import {
  DEFAULT_MOCK_BASE_URL,
  registerScenario,
} from './registerScenario.mjs';
import {
  HOSTED_SETTINGS_ORG_IDS,
  HOSTED_SETTINGS_TIME,
  defaultHostedSettingsOrganizations,
  feedItem,
  timelineFeedItems,
} from '../mock-server/routes/hosted-settings-fixtures.mjs';

export {
  HOSTED_SETTINGS_DIGEST_ID,
  HOSTED_SETTINGS_FACT_ID,
  HOSTED_SETTINGS_FEED_ITEM_ID,
  HOSTED_SETTINGS_INVOICE_ID,
  HOSTED_SETTINGS_ORG_IDS,
  HOSTED_SETTINGS_PASSWORD,
  HOSTED_SETTINGS_SUB_TEAM_ID,
  HOSTED_SETTINGS_TEAMMATES,
  HOSTED_SETTINGS_VIEWER,
} from '../mock-server/routes/hosted-settings-fixtures.mjs';

export const HOSTED_SETTINGS_LIVE_FEED_ITEM_ID = 'feed-e2e-live-1';

export const HOSTED_SETTINGS_LONG_TIMELINE_ITEM_COUNT = 40;

function liveFeedItem() {
  return feedItem({
    id: HOSTED_SETTINGS_LIVE_FEED_ITEM_ID,
    occurredAt: HOSTED_SETTINGS_TIME,
    prNumber: 43,
    title: 'Fixture pull request delivered live',
  });
}

export const HOSTED_SETTINGS_SCENARIOS = Object.freeze({
  'hosted-settings-signed-in': () => ({
    feed: { scriptedItems: [liveFeedItem()] },
  }),
  'hosted-settings-two-factor-user': () => ({
    twoFactorUser: true,
    feed: { scriptedItems: [liveFeedItem()] },
  }),
  'hosted-settings-long-timeline': () => ({
    feed: {
      items: timelineFeedItems(HOSTED_SETTINGS_LONG_TIMELINE_ITEM_COUNT),
      scriptedItems: [liveFeedItem()],
    },
  }),
  'hosted-settings-two-factor-pending': () => ({ mint: 'two-factor-pending' }),
  'hosted-settings-rate-limited': () => ({
    mint: 'rate-limited',
    retryAfterSeconds: 60,
  }),
  'hosted-settings-consume-rejected': () => ({ consume: 'login' }),
  'hosted-settings-integrations-disabled': () => ({
    integrationsEnabled: false,
    feed: { scriptedItems: [liveFeedItem()] },
  }),
  'hosted-settings-unsupported-server': () => ({ bootstrap: 'unsupported' }),
  'hosted-settings-viewer-mismatch': () => ({ bootstrap: 'viewer-mismatch' }),
  'hosted-settings-feed-reconnect': () => ({
    feed: { scriptedItems: [liveFeedItem()], dropAfterScripted: true },
  }),
  'hosted-settings-feed-reconnect-denied': () => ({
    feed: {
      scriptedItems: [liveFeedItem()],
      dropAfterScripted: true,
      reconnect: 'forbidden',
    },
  }),
  'hosted-settings-feed-reconnect-expired': () => ({
    feed: {
      scriptedItems: [liveFeedItem()],
      dropAfterScripted: true,
      reconnect: 'unauthorized',
    },
  }),
});

export function hostedSettingsCloudAccount(
  organizations = defaultHostedSettingsOrganizations(),
) {
  return {
    personalOrganizationId: HOSTED_SETTINGS_ORG_IDS.personal,
    organizations: organizations
      .filter((org) => !org.isPersonal)
      .map((org) => ({
        id: org.id,
        name: org.name,
        role: org.viewerRole,
        createdAt: HOSTED_SETTINGS_TIME,
        updatedAt: HOSTED_SETTINGS_TIME,
      })),
    teams: [],
    orgBillingStates: organizations
      .filter((org) => !org.isPersonal)
      .map((org) => ({
        organizationId: org.id,
        organizationName: org.name,
        teamsEntitled: org.lapsed === null,
      })),
  };
}

export function hostedSettingsScenario(
  nameOrSlice = 'hosted-settings-signed-in',
  { overrides = {}, syncCloudAccount = true, scenario = {} } = {},
) {
  let slice;
  if (typeof nameOrSlice === 'string') {
    const build = HOSTED_SETTINGS_SCENARIOS[nameOrSlice];
    if (build === undefined) {
      throw new Error(`Unknown hosted settings scenario: ${nameOrSlice}`);
    }
    slice = build();
  } else {
    slice = nameOrSlice;
  }
  const hostedSettings = { ...slice, ...overrides };
  return {
    ...scenario,
    cloud: {
      ...(syncCloudAccount
        ? hostedSettingsCloudAccount(hostedSettings.organizations)
        : {}),
      ...(scenario.cloud ?? {}),
    },
    hostedSettings,
  };
}

export function registerHostedSettingsScenario(
  apiKey,
  nameOrSlice = 'hosted-settings-signed-in',
  { baseUrl = DEFAULT_MOCK_BASE_URL, ...options } = {},
) {
  return registerScenario(
    baseUrl,
    apiKey,
    hostedSettingsScenario(nameOrSlice, options),
  );
}
