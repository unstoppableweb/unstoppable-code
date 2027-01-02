import { createCoreCoworkStore } from '@canopy/app-state/core-cowork';
import { createRelayCoreCoworkInvoker } from './relay-invoker';

export const cloudCoworkStore = createCoreCoworkStore({
  reconnect: () =>
    typeof window === 'undefined' || !window.canopyCore
      ? null
      : createRelayCoreCoworkInvoker(window.canopyCore),
});
