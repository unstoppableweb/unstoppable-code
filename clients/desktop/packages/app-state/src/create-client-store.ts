import type { CanopyClient } from '@canopy/app-core';
import { useCanopyClientStore } from './CanopyClientProvider';
import type { ClientStore } from './client-store-lifecycle';
export {
  CLIENT_STORE_ACTIVATE,
  CLIENT_STORE_DISPOSE,
  type ClientStore,
} from './client-store-lifecycle';

export function createClientStore<TState>(
  factory: (client: CanopyClient) => ClientStore<TState>,
): <TSelected>(selector: (state: TState) => TSelected) => TSelected {
  const storeKey = Symbol('client-store');

  return function useClientStore<TSelected>(
    selector: (state: TState) => TSelected,
  ): TSelected {
    const store = useCanopyClientStore(storeKey, factory);
    return store(selector);
  };
}
