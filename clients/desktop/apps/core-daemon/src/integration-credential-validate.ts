import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { defineRuntimeModule, type RuntimeModule } from '@canopy/core-runtime';
import {
  createCredentialValidateHandler,
  type LinearIntegrationPort,
} from '@canopy/core-runtime/node/github';
import {
  LINEAR_GRAPHQL_ENDPOINT,
  validateLinearApiToken,
} from '@canopy/core-runtime/node/linear';
import { CORE_INTEGRATION_INSTRUCTIONS } from '@canopy/protocol/canopy-core';
import type { DaemonEgressPolicy } from './egress-policy';

declare const __CANOPY_E2E__: boolean | undefined;

/** CAN-9905: serves `core.integration.credential.validate` for `linear.apiToken`. */
export const CORE_INTEGRATION_CREDENTIAL_VALIDATE_OPERATIONS: readonly string[] =
  ['core.integration.credential.validate'];

const DEFINITIONS = {
  'core.integration.credential.validate':
    CORE_INTEGRATION_INSTRUCTIONS['core.integration.credential.validate'],
};
const normHost = (h: string): string =>
  h
    .trim()
    .toLowerCase()
    .replace(/\.$/, '')
    .replace(/^\[(.*)\]$/, '$1');
async function isBlockedByEgress(
  endpoint: string,
  dataRoot: string,
  egressPolicy: DaemonEgressPolicy,
): Promise<boolean> {
  if (egressPolicy.profile === 'default') return false;
  try {
    const host = normHost(new URL(endpoint).hostname);
    if (!host) return true;
    if (host === 'localhost' || host === '127.0.0.1' || host === '::1')
      return false;
    const raw: unknown = JSON.parse(
      await readFile(join(dataRoot, 'local-only.json'), 'utf8'),
    );
    const list: unknown =
      typeof raw === 'object' && raw !== null
        ? Reflect.get(raw, 'allowedHosts')
        : undefined;
    return (
      !Array.isArray(list) ||
      !list.some(
        (e) =>
          typeof e === 'string' &&
          !/[*/:@\s]/.test(e.trim()) &&
          normHost(e) === host,
      )
    );
  } catch {
    return true;
  }
}

export function createDaemonIntegrationCredentialValidate(options: {
  readonly dataRoot: string;
  readonly egressPolicy: DaemonEgressPolicy;
  readonly validateLinearToken?: LinearIntegrationPort['validate'];
  readonly send?: typeof fetch;
  readonly endpoint?: string;
}): RuntimeModule {
  const e2eEndpoint =
    typeof __CANOPY_E2E__ !== 'undefined' && __CANOPY_E2E__
      ? process.env.CANOPY_LINEAR_API_BASE_URL?.trim()
      : undefined;
  const endpoint = options.endpoint ?? (e2eEndpoint || LINEAR_GRAPHQL_ENDPOINT);
  const validate: LinearIntegrationPort['validate'] =
    options.validateLinearToken ??
    (async (secret, { signal }) =>
      (await isBlockedByEgress(
        endpoint,
        options.dataRoot,
        options.egressPolicy,
      ))
        ? { valid: false, errorKind: 'unreachable' }
        : validateLinearApiToken(secret, {
            signal,
            send: options.send ?? globalThis.fetch,
            endpoint,
          }));
  return defineRuntimeModule({
    name: 'core.integration.credentialValidate',
    plane: 'core',
    definitions: { queries: {}, instructions: DEFINITIONS, streams: {} },
    handlers: {
      queries: {},
      instructions: {
        'core.integration.credential.validate': createCredentialValidateHandler(
          { linear: { validate } },
        ),
      },
      streams: {},
    },
  });
}
