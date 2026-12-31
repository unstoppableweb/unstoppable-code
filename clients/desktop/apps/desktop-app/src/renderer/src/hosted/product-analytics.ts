interface HostedProductAnalyticsModule {
  start: () => () => void;
}

const hostedModules = import.meta.glob<HostedProductAnalyticsModule>(
  './private/product-analytics.ts',
  { eager: true },
);

export function startHostedProductAnalytics(): () => void {
  const hosted = Object.values(hostedModules)[0];
  return hosted ? hosted.start() : (): void => undefined;
}
