import 'server-only';

import { deploymentLabels } from '@/hosted/registry';

/**
 * Non-secret deployment labels: the hosted monitoring's labels (already
 * published in the browser's RUM config) when set, else the app's own.
 */
export function getCloudDebugClientInfo(): {
  environment: string | null;
  build: string | null;
} {
  const labels = deploymentLabels.read();
  return {
    environment:
      labels.environment ||
      process.env.LOGGER_ENV?.trim() ||
      process.env.NODE_ENV?.trim() ||
      null,
    build:
      labels.build ||
      process.env.APP_VERSION?.trim() ||
      process.env.COMMIT_SHA?.trim() ||
      null,
  };
}
