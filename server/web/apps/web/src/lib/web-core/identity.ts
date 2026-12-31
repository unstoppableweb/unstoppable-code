import 'server-only';
import { createHash } from 'node:crypto';
import type { CoreRuntimeDescriptor } from '@canopy/protocol/canopy-core';
import { parseProfile } from '@/lib/config/env';

export const WEB_CORE_CURSOR_EPOCH = 'web-core-cursor-1';

export type WebCoreIdentity = Pick<
  CoreRuntimeDescriptor,
  'authorityId' | 'runtimeId' | 'hostId' | 'daemonEpoch' | 'profile'
> & { authorityId: string; buildVersion: string };

export class WebCoreIdentityUnavailableError extends Error {
  override readonly name = 'WebCoreIdentityUnavailableError';
  constructor(readonly missing: readonly string[]) {
    super(`Web core identity is not configured: ${missing.join(', ')}.`);
  }
}

const DEPLOYMENT_INPUTS = {
  LOGGER_ENV: 'development',
  CANOPY_WEB_CORE_DATA_AUTHORITY: 'local',
  CANOPY_WEB_CORE_RUNTIME_ID: 'local',
  CANOPY_WEB_CORE_HOST_ID: 'local',
} as const;

type DeploymentInput = keyof typeof DEPLOYMENT_INPUTS;

function selfhostDefault(
  name: DeploymentInput,
  env: NodeJS.ProcessEnv,
): string | undefined {
  if (parseProfile(env) !== 'selfhost') return undefined;
  if (name !== 'CANOPY_WEB_CORE_DATA_AUTHORITY') return 'selfhost';
  try {
    return new URL(env.BETTER_AUTH_URL?.trim() ?? '').origin;
  } catch {
    return undefined;
  }
}

export function webCoreIdentity(
  brandId: string,
  env: NodeJS.ProcessEnv = process.env,
): WebCoreIdentity {
  if (!/^[a-z][a-z0-9]*(?:[-_][a-z0-9]+)*$/.test(brandId))
    throw new Error('Invalid web core brand.');
  const production = env.NODE_ENV === 'production';
  const missing: string[] = [];
  const read = (name: DeploymentInput): string => {
    const value = env[name]?.trim();
    if (value) return value;
    const derived = selfhostDefault(name, env);
    if (derived !== undefined) return derived;
    if (production) missing.push(name);
    return DEPLOYMENT_INPUTS[name];
  };
  const environment = read('LOGGER_ENV');
  const dataAuthority = read('CANOPY_WEB_CORE_DATA_AUTHORITY');
  const runtimeId = read('CANOPY_WEB_CORE_RUNTIME_ID');
  const hostId = read('CANOPY_WEB_CORE_HOST_ID');
  if (missing.length > 0) throw new WebCoreIdentityUnavailableError(missing);
  const authorityId = createHash('sha256')
    .update(
      JSON.stringify([
        'canopy.web-authority',
        1,
        brandId,
        environment,
        dataAuthority,
      ]),
    )
    .digest('hex');
  return {
    authorityId,
    runtimeId,
    hostId,
    daemonEpoch: WEB_CORE_CURSOR_EPOCH,
    profile: 'core+worker',
    buildVersion: env.COMMIT_SHA?.trim() || 'development',
  };
}

export function webCorePrincipalId(user: {
  externalId: string;
  isAnonymous: boolean;
  isServiceAccount?: boolean;
}): string | null {
  return user.isAnonymous || user.isServiceAccount
    ? null
    : `user:${user.externalId}`;
}
