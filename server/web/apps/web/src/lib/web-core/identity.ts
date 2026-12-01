// ---------------------------------------------------------------------------
// Web core identity (CAN-4154, ADR 15).
//
// The hosted web core is one authority per brand, environment and canonical
// data authority (the Cloud SQL instance and database). Its runtime is the
// Helm release and its host the cluster/region, so pod restarts and rolling
// deploys keep all three; only `buildVersion` follows the commit. The cursor
// epoch moves only with a cursor-incompatible web core release.
//
// Callers are authenticated users. The agentic-core `ContextAccount`
// (`canopy-cloud-user-<id>`) is an execution handle and never an authority or
// a principal; organization access comes from the verified work owner or the
// selected navigation context (`verified-work-owner.ts`), never from here.
// ---------------------------------------------------------------------------

import 'server-only';
import { createHash } from 'node:crypto';
import type { CoreRuntimeDescriptor } from '@canopy/protocol/canopy-core';
import { parseProfile } from '@/lib/config/env';

/** Bump only when a web core release makes earlier event cursors unusable. */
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

/**
 * Self-host defaults (CAN-7958, Decision 7): environment and runtime/host
 * `selfhost`, data authority = the `BETTER_AUTH_URL` origin. A set value wins
 * per input. Changing `BETTER_AUTH_URL` therefore changes the authority ID.
 */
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

/**
 * The web core's runtime identity for `brandId`. Production refuses to guess
 * a missing deployment input, except under the self-host profile, which
 * derives stable defaults; local development and tests use local defaults.
 */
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
  // A versioned JSON tuple, like the local authority, so fields cannot run together.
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
    // The composition (ADR 26), not the install set. 03-protocol-and-lifecycle.md:
    // "`profile` describes installed composition" and "Callers gate on the
    // effective operation manifest, not runtime profile".
    profile: 'core+worker',
    buildVersion: env.COMMIT_SHA?.trim() || 'development',
  };
}

/**
 * The wire principal for a signed-in user, or `null` when the web core does
 * not serve that caller: guests and service accounts are refused in v1.
 */
export function webCorePrincipalId(user: {
  externalId: string;
  isAnonymous: boolean;
  /** Absent for browser sessions, which service accounts cannot open. */
  isServiceAccount?: boolean;
}): string | null {
  return user.isAnonymous || user.isServiceAccount
    ? null
    : `user:${user.externalId}`;
}
