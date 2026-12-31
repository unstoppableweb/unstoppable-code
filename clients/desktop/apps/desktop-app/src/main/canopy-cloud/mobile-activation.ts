import type { MobileActivationResponse } from '@canopy/protocol/mobile-promo';
import type { MobileActivationLoadOptions } from '@canopy/desktop-shared/types';
import { CanopyCloudClientError, requestCanopyCloudJson } from './client';

const MOBILE_ACTIVATION_CACHE_TTL_MS = 60_000;

const MOBILE_ACTIVATION_FORCED_REFRESH_FLOOR_MS = 30_000;

export type MobileActivationProbe =
  | { resolved: true; hasMobileActivation: boolean }
  | { resolved: false };

let cachedProbe:
  | {
      value: Extract<MobileActivationProbe, { resolved: true }>;
      cachedAt: number;
      expiresAt: number;
    }
  | undefined;
let inFlightProbe: Promise<MobileActivationProbe> | undefined;
let lastFailureAt: number | undefined;
let cacheGeneration = 0;

export async function probeMobileActivation(
  options: MobileActivationLoadOptions = {},
): Promise<MobileActivationProbe> {
  const now = Date.now();
  if (cachedProbe) {
    const freshUntil = options.forceRefresh
      ? cachedProbe.cachedAt + MOBILE_ACTIVATION_FORCED_REFRESH_FLOOR_MS
      : cachedProbe.expiresAt;
    if (freshUntil > now) {
      return cachedProbe.value;
    }
  }

  if (
    lastFailureAt !== undefined &&
    lastFailureAt + MOBILE_ACTIVATION_FORCED_REFRESH_FLOOR_MS > now
  ) {
    return { resolved: false };
  }

  if (inFlightProbe) {
    return inFlightProbe;
  }

  const generation = cacheGeneration;
  const request: Promise<MobileActivationProbe> =
    (async (): Promise<MobileActivationProbe> => {
      try {
        const response = await requestCanopyCloudJson<MobileActivationResponse>(
          '/api/v1/mobile-activation',
        );
        const value = {
          resolved: true,
          hasMobileActivation: response.hasMobileActivation,
        } as const;
        if (generation === cacheGeneration) {
          const cachedAt = Date.now();
          cachedProbe = {
            value,
            cachedAt,
            expiresAt: cachedAt + MOBILE_ACTIVATION_CACHE_TTL_MS,
          };
          lastFailureAt = undefined;
        }
        return value;
      } catch (error) {
        if (error instanceof CanopyCloudClientError && error.status === 404) {
          const value = {
            resolved: true,
            hasMobileActivation: false,
          } as const;
          if (generation === cacheGeneration) {
            const cachedAt = Date.now();
            cachedProbe = {
              value,
              cachedAt,
              expiresAt: cachedAt + MOBILE_ACTIVATION_CACHE_TTL_MS,
            };
            lastFailureAt = undefined;
          }
          return value;
        }
        if (generation === cacheGeneration) {
          lastFailureAt = Date.now();
        }
        return { resolved: false };
      }
    })().finally(() => {
      if (inFlightProbe === request) {
        inFlightProbe = undefined;
      }
    });
  inFlightProbe = request;
  return request;
}

export function invalidateMobileActivationCache(): void {
  cachedProbe = undefined;
  inFlightProbe = undefined;
  lastFailureAt = undefined;
  cacheGeneration += 1;
}
