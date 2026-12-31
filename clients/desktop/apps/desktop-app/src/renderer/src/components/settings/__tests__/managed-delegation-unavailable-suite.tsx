import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { ManagedDelegationSettings } from '../ManagedDelegationSettings';

export function registerManagedDelegationUnavailableSuite(): void {
  it('the helper agents setting saves nothing while it is unavailable (CAN-9907)', async () => {
    const api = Object.getOwnPropertyDescriptor(window, 'api');
    const savePreferences = jest.fn();
    const unsubscribed = (): (() => void) => (): void => undefined;
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        managedDelegation: {
          getModelPolicyCatalog: () =>
            Promise.resolve({ ok: false, error: 'not needed' }),
        },
        onModelRegistryUpdated: unsubscribed,
        onPreferencesSynced: unsubscribed,
        savePreferences,
      },
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          <ManagedDelegationSettings
            available={false}
            initialMode="proactive"
          />,
        );
        await Promise.resolve();
      });
      const select = container.querySelector<HTMLButtonElement>(
        '[data-testid="settings-managed-delegation-mode"]',
      );
      expect(select?.disabled).toBe(true);
      act(() => select?.click());
      expect(savePreferences).not.toHaveBeenCalled();
    } finally {
      act(() => root.unmount());
      container.remove();
      if (api) Object.defineProperty(window, 'api', api);
      else Reflect.deleteProperty(window, 'api');
    }
  });
}
