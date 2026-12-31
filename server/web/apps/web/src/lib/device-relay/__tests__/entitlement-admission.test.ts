import {
  checkRemoteControlAdmissionEntitlement,
  isRemoteControlEntitledForBrowserUser,
} from '@/lib/remote-control-entitlement';
import { resolveUserEntitlements } from '@/lib/billing/entitlements';
import { variationWithSource } from '@/lib/feature-flags/server';
import { isCanopyBillingEnabledForBrowserUser } from '@/lib/feature-flags/billing';
import { buildBrowserUserFeatureFlagContext } from '@/lib/feature-flags/context';

jest.mock('@/lib/billing/entitlements', () => ({
  resolveUserEntitlements: jest.fn(),
}));
jest.mock('@/lib/feature-flags/server', () => ({
  variationWithSource: jest.fn(),
  variation: jest.fn(),
}));
jest.mock('@/lib/feature-flags/billing', () => ({
  isCanopyBillingEnabledForBrowserUser: jest.fn(),
  isCanopyBillingEnabledForApiUser: jest.fn(),
}));
jest.mock('@/lib/feature-flags/context', () => ({
  buildBrowserUserFeatureFlagContext: jest.fn(),
  buildApiUserFeatureFlagContext: jest.fn(),
}));
const mockFindUser = jest.fn<Promise<{ id: number } | null>, [unknown]>();
jest.mock('@/lib/prisma', () => ({
  prisma: { user: { findUnique: (args: unknown) => mockFindUser(args) } },
}));
jest.mock('@/lib/logger', () => ({ loggerFor: () => ({ warn: jest.fn() }) }));
const user = { externalId: 'account', email: 'person@example.test' };

beforeEach(() => {
  jest.resetAllMocks();
  jest
    .mocked(buildBrowserUserFeatureFlagContext)
    .mockResolvedValue({ kind: 'user', key: 'account' });
  jest
    .mocked(variationWithSource)
    .mockResolvedValue({ value: true, source: 'live' });
  jest.mocked(resolveUserEntitlements).mockResolvedValue({
    plan: null,
    source: 'none',
    trial: null,
    coveringOrgs: [],
    capabilities: [],
    pendingCancellation: null,
  });
  mockFindUser.mockResolvedValue({ id: 1 });
});

it('allows billing-off without an identity read and admits billing-on whatever the stored subscription state', async () => {
  jest
    .mocked(variationWithSource)
    .mockResolvedValue({ value: false, source: 'live' });
  expect(await checkRemoteControlAdmissionEntitlement(user)).toBe('allowed');
  expect(mockFindUser).not.toHaveBeenCalled();
  jest
    .mocked(variationWithSource)
    .mockResolvedValue({ value: true, source: 'live' });
  expect(await checkRemoteControlAdmissionEntitlement(user)).toBe('allowed');
  expect(mockFindUser).toHaveBeenCalledTimes(1);
  expect(mockFindUser).toHaveBeenLastCalledWith({
    where: { externalId: 'account' },
    select: { id: true },
  });
  expect(resolveUserEntitlements).not.toHaveBeenCalled();
});

it('fails closed on unavailable/cached billing decisions and identity resolution errors', async () => {
  for (const source of ['unavailable', 'cached'] as const) {
    jest
      .mocked(variationWithSource)
      .mockResolvedValue({ value: false, source });
    expect(await checkRemoteControlAdmissionEntitlement(user)).toBe(
      'unavailable',
    );
  }
  expect(mockFindUser).not.toHaveBeenCalled();
  jest
    .mocked(variationWithSource)
    .mockRejectedValue(new Error('flag provider unavailable'));
  expect(await checkRemoteControlAdmissionEntitlement(user)).toBe(
    'unavailable',
  );
  jest
    .mocked(variationWithSource)
    .mockResolvedValue({ value: true, source: 'live' });
  mockFindUser.mockRejectedValue(new Error('database unavailable'));
  expect(await checkRemoteControlAdmissionEntitlement(user)).toBe(
    'unavailable',
  );
  mockFindUser.mockResolvedValue(null);
  expect(await checkRemoteControlAdmissionEntitlement(user)).toBe('denied');
});

it('fails open with billing off and closed if its identity read rejects', async () => {
  jest.mocked(isCanopyBillingEnabledForBrowserUser).mockResolvedValue(false);
  expect(await isRemoteControlEntitledForBrowserUser(user)).toBe(true);
  jest.mocked(isCanopyBillingEnabledForBrowserUser).mockResolvedValue(true);
  expect(await isRemoteControlEntitledForBrowserUser(user)).toBe(true);
  mockFindUser.mockRejectedValue(new Error('unavailable'));
  expect(await isRemoteControlEntitledForBrowserUser(user)).toBe(false);
});

it('does not infer an account from email when the authoritative identity is missing', async () => {
  mockFindUser.mockResolvedValue(null);
  expect(
    await checkRemoteControlAdmissionEntitlement({
      email: 'unknown@example.test',
    }),
  ).toBe('denied');
  expect(resolveUserEntitlements).not.toHaveBeenCalled();
});
