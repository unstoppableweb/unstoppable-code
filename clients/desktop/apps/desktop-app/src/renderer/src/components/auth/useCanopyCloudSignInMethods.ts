import { useEffect, useState } from 'react';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import type { CanopyCloudSignInMethods } from '@canopy/desktop-shared/types';

export type CanopyCloudSignInMethodsState =
  | { kind: 'loading' }
  | CanopyCloudSignInMethods;

export function useCanopyCloudSignInMethods(): CanopyCloudSignInMethodsState {
  const [state, setState] = useState<CanopyCloudSignInMethodsState>({
    kind: 'loading',
  });
  useEffect(() => {
    let cancelled = false;
    const load = window.api?.getCanopyCloudSignInMethods;
    if (typeof load !== 'function') {
      setState({ kind: 'legacy' });
      return;
    }
    void load()
      .then((methods) => {
        if (!cancelled) setState(methods);
      })
      .catch((error: unknown) => {
        reportClientAppError(error);
        if (!cancelled) setState({ kind: 'legacy' });
      });
    return (): void => {
      cancelled = true;
    };
  }, []);
  return state;
}
