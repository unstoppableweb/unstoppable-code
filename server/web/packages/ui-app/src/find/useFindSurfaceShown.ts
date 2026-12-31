'use client';

import {
  usePanelHostState,
  usePanelVisible,
} from '../code/panels/panel-contexts';

export function useFindSurfaceShown(): boolean {
  const hostVisible = usePanelHostState().visible !== false;
  const tabVisible = usePanelVisible();
  return hostVisible && tabVisible;
}
