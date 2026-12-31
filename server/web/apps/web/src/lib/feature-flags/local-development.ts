import { isLaunchDarklyConfigured } from './server';

export function isOrdinaryLocalDevelopmentWithoutLaunchDarkly(): boolean {
  return process.env.NODE_ENV === 'development' && !isLaunchDarklyConfigured();
}
