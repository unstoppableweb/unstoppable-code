import type { FeatureFlagRetryTrigger } from './service';

interface TriggerEventSource {
  on(event: string, listener: () => void): unknown;
  removeListener(event: string, listener: () => void): unknown;
}

export interface FeatureFlagRecoveryEventSources {
  app: TriggerEventSource;
  powerMonitor: TriggerEventSource;
}

export function installFeatureFlagRecoveryTriggers(
  service: { requestRetry(trigger: FeatureFlagRetryTrigger): void },
  sources: FeatureFlagRecoveryEventSources,
): () => void {
  const onWindowFocus = (): void => {
    service.requestRetry('window_focus');
  };
  const onPowerResume = (): void => {
    service.requestRetry('power_resume');
  };
  sources.app.on('browser-window-focus', onWindowFocus);
  sources.powerMonitor.on('resume', onPowerResume);
  sources.powerMonitor.on('unlock-screen', onPowerResume);
  return (): void => {
    sources.app.removeListener('browser-window-focus', onWindowFocus);
    sources.powerMonitor.removeListener('resume', onPowerResume);
    sources.powerMonitor.removeListener('unlock-screen', onPowerResume);
  };
}
