import { useUsageLimitResumePromptStore } from '@/stores/usageLimitResumePromptStore';

interface CanopyUsageLimitResumeTestApi {
  open(provider: 'claude' | 'codex'): void;
}

declare global {
  interface Window {
    __canopyUsageLimitResumeTestApi?: CanopyUsageLimitResumeTestApi;
  }
}

export function installUsageLimitResumeTestApi(): (() => void) | undefined {
  if (!__CANOPY_E2E__) {
    return undefined;
  }

  const api: CanopyUsageLimitResumeTestApi = {
    open: (provider): void => {
      useUsageLimitResumePromptStore.getState().open(provider);
    },
  };

  window.__canopyUsageLimitResumeTestApi = api;
  return (): void => {
    if (window.__canopyUsageLimitResumeTestApi === api) {
      delete window.__canopyUsageLimitResumeTestApi;
    }
  };
}
