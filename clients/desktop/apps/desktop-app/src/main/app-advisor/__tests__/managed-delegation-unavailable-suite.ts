import { isManagedDelegationAvailable } from '@canopy/core-runtime/storage';
import type { PreferencesData } from '@canopy/desktop-shared/types';
import { dispatchAdvisorSettingsAction } from '../advisor-settings-actions';

export function registerManagedDelegationUnavailableSuite(store: {
  read(): Promise<PreferencesData>;
  save(patch: Partial<PreferencesData>): Promise<unknown>;
}): void {
  it('App Advisor changes no helper agents setting while core-daemon owns the records (CAN-9907)', async () => {
    await store.save({ managedDelegationMode: 'proactive' });
    const unasked = jest.fn(() => Promise.reject(new Error('not asked')));
    const owned = {
      id: 'delegation_records',
      transitionOwner: 'daemon',
      currentWriters: ['daemon'],
      schemaVersion: 'none',
      backupPolicy: 'none',
    } as const;
    await expect(
      dispatchAdvisorSettingsAction(
        { type: 'settings.set_managed_delegation_mode', mode: 'off' },
        {
          read: unasked,
          update: unasked,
          confirm: unasked,
          managedDelegationAvailable: () =>
            isManagedDelegationAvailable([owned]),
          setLaunchAtLogin: unasked,
          accountProxyStatus: unasked,
        },
      ),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: 'surface_unavailable' },
    });
    expect(unasked).not.toHaveBeenCalled();
    expect((await store.read()).managedDelegationMode).toBe('proactive');
  });
}
