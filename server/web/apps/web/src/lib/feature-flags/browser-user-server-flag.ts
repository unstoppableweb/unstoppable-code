import {
  buildBrowserUserFeatureFlagContext,
  type BrowserFeatureFlagUser,
} from './context';
import { serverOnlyFlagFailureValue, serverOnlyVariation } from './server';
import {
  SERVER_ONLY_FEATURE_FLAGS,
  type ServerOnlyFeatureFlagName,
} from './server-only';
import { loggerFor } from '../logger';

type BrowserUserServerFeatureFlag =
  (typeof SERVER_ONLY_FEATURE_FLAGS)[ServerOnlyFeatureFlagName];

function warnFeatureFlagBrowserUserContext(
  label: string,
  error: unknown,
): void {
  loggerFor('feature-flags').warn(`Browser ${label} context failed`, {
    error,
  });
}

export async function evaluateBrowserUserServerFlag(
  flag: BrowserUserServerFeatureFlag,
  user: BrowserFeatureFlagUser,
  warningLabel: string,
): Promise<boolean> {
  try {
    return await serverOnlyVariation(
      flag.key,
      await buildBrowserUserFeatureFlagContext(user),
    );
  } catch (error) {
    warnFeatureFlagBrowserUserContext(warningLabel, error);
    return serverOnlyFlagFailureValue(flag);
  }
}
