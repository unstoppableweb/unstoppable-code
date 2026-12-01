import { isLaunchDarklyConfigured } from './server';

/**
 * Local review surfaces may open dark-launched server paths only when there is
 * no LaunchDarkly environment to honour. A configured SDK key always wins,
 * including when its evaluated variation is false.
 */
export function isOrdinaryLocalDevelopmentWithoutLaunchDarkly(): boolean {
  return process.env.NODE_ENV === 'development' && !isLaunchDarklyConfigured();
}
