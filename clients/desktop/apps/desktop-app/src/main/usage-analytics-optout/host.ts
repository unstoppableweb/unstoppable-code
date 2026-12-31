import { app } from 'electron';
import { BRAND } from '@canopy/brand/current';
import { compiledBuildIdentity } from '@canopy/core-runtime/node/build-identity';
import {
  USAGE_ANALYTICS_OPT_OUT_CHANNELS,
  USAGE_ANALYTICS_OPT_OUT_PATH,
} from '@canopy/protocol/usage-analytics-optout';
import { getCanopyCloudBaseUrl } from '../canopy-cloud/config';
import { readStoredProductAnalyticsChoice } from '../lib/preferences-store';
import { getUsageDataPolicy } from '../lib/usage-data-policy';
import { allowsAutomaticCall } from '../local-only/policy';
import { createFileOptOutMarkerStore } from './marker-store';
import {
  startUsageAnalyticsOptOutPing,
  type OptOutChannel,
  type UsageAnalyticsOptOutPingHandle,
} from './ping';

function readBuildChannel(): OptOutChannel | null {
  if (__CANOPY_E2E__) return null;
  let build: string;
  try {
    build = compiledBuildIdentity(BRAND.id).build;
  } catch {
    return null;
  }
  return USAGE_ANALYTICS_OPT_OUT_CHANNELS.find((c) => c === build) ?? null;
}

export function startProductionUsageAnalyticsOptOutPing(
  isQuitting: () => boolean,
): UsageAnalyticsOptOutPingHandle {
  return startUsageAnalyticsOptOutPing({
    channel: readBuildChannel(),
    isPackaged: app.isPackaged,
    allowsAutomaticCall: allowsAutomaticCall(
      'telemetry.usage-analytics-optout',
    ),
    policy: getUsageDataPolicy(),
    readStoredProductAnalytics: readStoredProductAnalyticsChoice,
    isQuitting,
    markerStore: createFileOptOutMarkerStore(() => app.getPath('userData')),
    resolveEndpointUrl: () =>
      `${getCanopyCloudBaseUrl()}${USAGE_ANALYTICS_OPT_OUT_PATH}`,
    fetch: (url, init) => fetch(url, init),
  });
}
