import { registerShareMembership } from './shareMembership.mjs';

export function sharedPlanScenario({
  plans = [],
  stream = 'enabled',
  enforceSnapshotHash = true,
  signalOnPut = false,
  getDelayMs,
  getError,
  putError,
} = {}) {
  return {
    sharedPlans: {
      plans,
      stream,
      enforceSnapshotHash,
      signalOnPut,
      ...(getDelayMs === undefined ? {} : { getDelayMs }),
      ...(getError === undefined ? {} : { getError }),
      ...(putError === undefined ? {} : { putError }),
    },
  };
}

export async function registerSharedPlanScenario(apiKey, options = {}) {
  const {
    baseUrl,
    organizations,
    teams,
    scenario = {},
    ...planOptions
  } = options;
  return registerShareMembership(apiKey, {
    ...(baseUrl === undefined ? {} : { baseUrl }),
    ...(organizations === undefined ? {} : { organizations }),
    ...(teams === undefined ? {} : { teams }),
    scenario: { ...scenario, ...sharedPlanScenario(planOptions) },
  });
}
