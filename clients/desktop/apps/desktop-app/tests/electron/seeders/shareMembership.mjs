import {
  DEFAULT_MOCK_BASE_URL,
  registerScenario,
} from './registerScenario.mjs';

const TIMESTAMP = '2026-01-01T00:00:00.000Z';

export const SHARE_MEMBERSHIP_ORGANIZATION = {
  id: '44444444-4444-4444-8444-444444444441',
  name: 'Acme Robotics',
  role: 'MEMBER',
  createdAt: TIMESTAMP,
  updatedAt: TIMESTAMP,
};

export const SHARE_MEMBERSHIP_TEAM = {
  id: '55555555-5555-4555-8555-555555555551',
  name: 'Platform',
  organization: {
    id: SHARE_MEMBERSHIP_ORGANIZATION.id,
    name: SHARE_MEMBERSHIP_ORGANIZATION.name,
    createdAt: TIMESTAMP,
    updatedAt: TIMESTAMP,
  },
  createdAt: TIMESTAMP,
  updatedAt: TIMESTAMP,
};

export async function registerShareMembership(apiKey, options = {}) {
  const {
    organizations = [SHARE_MEMBERSHIP_ORGANIZATION],
    teams = [SHARE_MEMBERSHIP_TEAM],
    baseUrl = DEFAULT_MOCK_BASE_URL,
    scenario = {},
  } = options;
  return registerScenario(baseUrl, apiKey, {
    ...scenario,
    cloud: { ...(scenario.cloud ?? {}), organizations, teams },
  });
}
