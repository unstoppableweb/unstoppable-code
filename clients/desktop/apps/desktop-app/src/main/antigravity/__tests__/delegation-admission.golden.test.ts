// An Antigravity session launches as a Canopy-defined custom agent that
// inherits nothing from the repository and exposes only host-gated tools; the
// committed isolation evidence records this for the child launch shape. A
// break either hides Google delegates that are safe to run or admits them on
// a host or flag state where Antigravity is unavailable.
import { initAntigravityModels } from '@canopy/execution-engine/model-catalog';
import { toAntigravityModelId } from '@canopy/protocol/models';
import {
  buildManagedDelegationPolicyCatalog,
  managedDelegationModelPolicyDiscoveryReason,
} from '../../agents/delegation/model-policy';
import {
  getAuthoritativeConfiguredModel,
  loadModelsFromPackageJson,
} from '../../lib/model-config';
import { setAntigravitySignIn } from '../account';

const mockHarnessEnabled = jest.fn<boolean, []>();
const mockHostOperatingSystem = jest.fn<string, []>();

jest.mock('../feature-flag', () => ({
  isAntigravityHarnessEnabled: (): boolean => mockHarnessEnabled(),
}));
jest.mock('@canopy/core-platform/host-platform', () => ({
  ...jest.requireActual<Record<string, unknown>>(
    '@canopy/core-platform/host-platform',
  ),
  hostOperatingSystem: (): string => mockHostOperatingSystem(),
}));

import {
  antigravityChildAdmission,
  antigravityDelegateRawModel,
  antigravityNativeDiscoveryIsolation,
} from '../delegation-admission';

describe('Antigravity delegate admission', () => {
  beforeEach(() => {
    mockHarnessEnabled.mockReturnValue(true);
    mockHostOperatingSystem.mockReturnValue('darwin');
  });

  it('admits Antigravity delegates once native discovery isolation is qualified', () => {
    expect(antigravityNativeDiscoveryIsolation()).toEqual({ qualified: true });
    expect(antigravityChildAdmission()).toEqual({ admitted: true });
  });

  it('stays unavailable when the harness flag is off', () => {
    mockHarnessEnabled.mockReturnValue(false);
    expect(antigravityChildAdmission()).toEqual({
      admitted: false,
      reason: 'Antigravity is unavailable. Choose another model.',
    });
  });

  it('stays unavailable on a non-darwin host', () => {
    mockHostOperatingSystem.mockReturnValue('linux');
    expect(antigravityChildAdmission()).toEqual({
      admitted: false,
      reason:
        "Antigravity delegates aren't available on this platform yet. Choose another model.",
    });
  });

  it('keeps the Google subscription model rule', () => {
    expect(
      antigravityDelegateRawModel(toAntigravityModelId('claude-sonnet-5-5')),
    ).toBeUndefined();
  });

  it('offers the Google account billing switch before sign-in on eligible Macs', () => {
    const group = {
      id: 'antigravity:account',
      label: 'Antigravity · Google account',
      description: 'Uses your signed-in Google account',
    };
    expect(buildManagedDelegationPolicyCatalog().billingGroups).toContainEqual(
      group,
    );
    mockHostOperatingSystem.mockReturnValue('linux');
    expect(
      buildManagedDelegationPolicyCatalog().billingGroups,
    ).not.toContainEqual(group);
    mockHostOperatingSystem.mockReturnValue('darwin');
    mockHarnessEnabled.mockReturnValue(false);
    expect(
      buildManagedDelegationPolicyCatalog().billingGroups,
    ).not.toContainEqual(group);
  });

  it('applies both Allowed models modes to discovered Gemini delegates', () => {
    const modelId = toAntigravityModelId('gemini-3.1-pro');
    const routeKey = 'antigravity:account';
    loadModelsFromPackageJson();
    initAntigravityModels([
      {
        id: modelId,
        rawModelId: 'gemini-3.1-pro',
        label: 'Gemini 3.1 Pro',
        supportedThinkingLevels: [],
      },
    ]);
    setAntigravitySignIn('connected');
    try {
      expect(getAuthoritativeConfiguredModel(modelId)?.enabled).toBe(true);
      expect(
        buildManagedDelegationPolicyCatalog().models.find(
          (model) => model.modelId === modelId,
        )?.routes,
      ).toEqual([
        {
          key: routeKey,
          billingGroup: routeKey,
          label: 'Antigravity · Google account',
          availability: 'available',
        },
      ]);
      expect(
        managedDelegationModelPolicyDiscoveryReason(
          {
            version: 1,
            mode: 'all',
            selectedModelIds: [],
            modelRoutes: {},
            disabledBillingGroups: [routeKey],
          },
          modelId,
        ),
      ).toBeDefined();
      expect(
        managedDelegationModelPolicyDiscoveryReason(
          {
            version: 1,
            mode: 'selected',
            selectedModelIds: [modelId],
            modelRoutes: { [modelId]: [routeKey] },
            disabledBillingGroups: [],
          },
          modelId,
        ),
      ).toBeUndefined();
    } finally {
      initAntigravityModels([]);
      setAntigravitySignIn('unknown');
    }
  });
});
