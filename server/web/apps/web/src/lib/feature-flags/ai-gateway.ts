import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import {
  buildBrowserUserFeatureFlagContext,
  type BrowserFeatureFlagUser,
} from './context';
import type { LDContext } from '@launchdarkly/node-server-sdk';
import { serverOnlyVariation, variation } from './server';
import { evaluateBrowserUserServerFlag } from './browser-user-server-flag';
import { SERVER_ONLY_FEATURE_FLAGS } from './server-only';

export async function isAiGatewaySettingsEnabled(
  user: BrowserFeatureFlagUser,
): Promise<boolean> {
  try {
    return await variation(
      CLIENT_FEATURE_FLAGS.canopyAiGatewaySettingsEnabled.key,
      await buildBrowserUserFeatureFlagContext(user),
    );
  } catch {
    return CLIENT_FEATURE_FLAGS.canopyAiGatewaySettingsEnabled
      .launchDarklyEnabledUnavailableValue;
  }
}

/** Server-only gate for cloud-chat AI gateway keys (CAN-5809). */
export function isCloudAiGatewayEnabled(
  user: BrowserFeatureFlagUser,
): Promise<boolean> {
  return evaluateBrowserUserServerFlag(
    SERVER_ONLY_FEATURE_FLAGS.cloudAiGatewayEnabled,
    user,
    'cloud-ai-gateway',
  );
}

/** Server-only gate for a person's own Anthropic and OpenAI keys in cloud chats. */
export function isCloudProviderKeysEnabled(
  user: BrowserFeatureFlagUser,
): Promise<boolean> {
  return evaluateBrowserUserServerFlag(
    SERVER_ONLY_FEATURE_FLAGS.cloudProviderKeysEnabled,
    user,
    'cloud-provider-keys',
  );
}

const ANONYMOUS_AI_GATEWAY_CONTEXT: LDContext = {
  kind: 'user',
  key: 'anonymous-web-cloud-ai-gateway',
};

/**
 * The cloud AI gateway flag for a signed-out page that describes what a new
 * account can do, such as the sign-up notice. Anything that reads or uses a
 * gateway evaluates it for the signed-in person instead.
 */
export async function isCloudAiGatewayEnabledForAnonymous(): Promise<boolean> {
  return (
    (await serverOnlyVariation(
      SERVER_ONLY_FEATURE_FLAGS.cloudAiGatewayEnabled.key,
      ANONYMOUS_AI_GATEWAY_CONTEXT,
    )) === true
  );
}

const ANONYMOUS_PROVIDER_KEYS_CONTEXT: LDContext = {
  kind: 'user',
  key: 'anonymous-web-cloud-provider-keys',
};

/**
 * The provider-keys flag for a signed-out page that describes what a new
 * account can do, such as the sign-up notice. Anything that reads or uses a
 * key evaluates it for the signed-in person instead.
 */
export async function isCloudProviderKeysEnabledForAnonymous(): Promise<boolean> {
  return (
    (await serverOnlyVariation(
      SERVER_ONLY_FEATURE_FLAGS.cloudProviderKeysEnabled.key,
      ANONYMOUS_PROVIDER_KEYS_CONTEXT,
    )) === true
  );
}

/**
 * Server-only gate for free sandbox compute on a 0-credit Personal account's
 * own key or gateway turns, up to the monthly cap.
 */
export function isOwnKeyComputeAllowanceEnabled(
  user: BrowserFeatureFlagUser,
): Promise<boolean> {
  return evaluateBrowserUserServerFlag(
    SERVER_ONLY_FEATURE_FLAGS.ownKeyComputeAllowanceEnabled,
    user,
    'own-key-compute-allowance',
  );
}
