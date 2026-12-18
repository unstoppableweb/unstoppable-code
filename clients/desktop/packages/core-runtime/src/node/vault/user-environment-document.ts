import { Buffer } from 'node:buffer';
import type { ExecutionSecretBinding } from '@canopy/protocol/canopy-core';
import {
  ENVIRONMENT_SECRET_RECORD,
  environmentSecretSlot,
  storedSecretRef,
} from '../execution-secrets/stored-secret-ref';
import {
  normalizeEnvironmentConfig,
  resolveEnvironmentForRuntime,
  resolveEnvironmentSecretSlots,
  type DefaultEnvironmentNames,
  type EnvironmentConfigData,
  type ResolveEnvironmentRequest,
} from '../../user-environment';

const INVALID_DOCUMENT = 'Invalid environment document.';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The `user-environment-secrets` family's document (CAN-10295): the whole
 * config with plaintext values, so the daemon's copy needs no decryption.
 */
export function encodeUserEnvironmentDocument(
  config: EnvironmentConfigData,
): string {
  return JSON.stringify({
    version: 2,
    environments: config.environments,
    globalRuntimes: config.globalRuntimes,
    workspaceAssignments: config.workspaceAssignments,
  });
}

/**
 * Decodes and normalizes the document as main normalizes its file. Any
 * failure throws one fixed error with no cause: a `JSON.parse` message can
 * echo values.
 */
export function decodeUserEnvironmentDocument(
  material: Uint8Array,
  now: string,
  names: DefaultEnvironmentNames,
): EnvironmentConfigData {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(material).toString('utf8'));
  } catch {
    throw new Error(INVALID_DOCUMENT);
  }
  if (
    !isRecord(parsed) ||
    parsed.version !== 2 ||
    !Array.isArray(parsed.environments)
  )
    throw new Error(INVALID_DOCUMENT);
  return normalizeEnvironmentConfig(parsed, now, names);
}

/** Main's `getUserEnvironmentForInjection` over a config it already holds. */
export function userEnvironmentForInjection(
  config: EnvironmentConfigData,
  request?: ResolveEnvironmentRequest,
): Record<string, string> {
  const effective = request ?? { runtime: 'canopy' };
  const resolved = resolveEnvironmentForRuntime(config, effective);
  return effective.values === 'public'
    ? resolved.publicApplied
    : resolved.applied;
}

/** The stored-secret bindings for each secret the runtime applies. */
export function userEnvironmentSecretBindings(
  config: EnvironmentConfigData,
  request: ResolveEnvironmentRequest,
): ExecutionSecretBinding[] {
  return resolveEnvironmentSecretSlots(config, request).map(
    ({ key, environmentId }) => ({
      name: key,
      source: {
        kind: 'stored-secret',
        family: 'environment',
        record: ENVIRONMENT_SECRET_RECORD,
        ref: storedSecretRef(
          'environment',
          ENVIRONMENT_SECRET_RECORD,
          environmentSecretSlot(environmentId, key),
        ),
      },
    }),
  );
}

/** Every variable marked secret, by reference, as main's reader maps them. */
export function userEnvironmentSecretValues(
  config: EnvironmentConfigData,
): Map<string, string> {
  const values = new Map<string, string>();
  for (const environment of config.environments)
    for (const entry of environment.variables)
      if (entry.secret === true)
        values.set(
          storedSecretRef(
            'environment',
            ENVIRONMENT_SECRET_RECORD,
            environmentSecretSlot(environment.id, entry.key),
          ),
          entry.value,
        );
  return values;
}
