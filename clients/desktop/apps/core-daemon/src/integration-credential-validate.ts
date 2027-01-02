import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  defineRuntimeModule,
  type CanopyHandlerContext,
  type RuntimeModule,
} from '@canopy/core-runtime';
import {
  createCredentialValidateHandler,
  type CredentialProbeOutcome,
  type LinearIntegrationPort,
} from '@canopy/core-runtime/node/github';
import {
  LINEAR_GRAPHQL_ENDPOINT,
  validateLinearApiToken,
} from '@canopy/core-runtime/node/linear';
import {
  CORE_INTEGRATION_CREDENTIAL_VALIDATE_SCHEMA_REVISION,
  CORE_INTEGRATION_INSTRUCTIONS,
  LOCAL_MODEL_GATEWAY_READ,
} from '@canopy/protocol/canopy-core';
import { GATEWAY_VALIDATE_REVISION } from '@canopy/protocol/model-gateway/discovery';
import {
  createDaemonGatewayValidationPort,
  type GatewayValidationCustody,
} from './gateway-credential-validation';
import { readDeviceGateway } from './local-model-gateway';
import type {
  CloudAccountAuthorityRead,
  DaemonCloudEndpoint,
} from '@canopy/core-runtime/node/cloud-account/daemon';
import { createCloudKeyStatusPort } from './cloud-key-status';
import type { DaemonEgressPolicy } from './egress-policy';

declare const __CANOPY_E2E__: boolean | undefined;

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
export async function isBlockedByEgress(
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

export async function isGatewayValidateBlocked(
  url: string,
  configured: boolean,
  dataRoot: string,
  egressPolicy: DaemonEgressPolicy,
): Promise<boolean> {
  return (
    !(configured && egressPolicy.profile === 'self-host') &&
    isBlockedByEgress(url, dataRoot, egressPolicy)
  );
}

export function createDaemonIntegrationCredentialValidate(options: {
  readonly dataRoot: string;
  readonly egressPolicy: DaemonEgressPolicy;
  readonly validateLinearToken?: LinearIntegrationPort['validate'];
  readonly send?: typeof fetch;
  readonly endpoint?: string;
  readonly cloud?: DaemonCloudEndpoint | null;
  readonly cloudDisplayName?: string;
  readonly gateway?: {
    readonly secureDataRoot: string;
    readAccount(): Promise<CloudAccountAuthorityRead>;
    readonly custody?: Omit<GatewayValidationCustody, 'probe'> & {
      probe(
        params: Parameters<GatewayValidationCustody['probe']>[0],
        context: CanopyHandlerContext,
      ): Promise<unknown>;
    };
  };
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
  const cloud = options.cloud;
  const cloudPort =
    cloud &&
    createCloudKeyStatusPort({
      cloud,
      cloudDisplayName: options.cloudDisplayName ?? 'Canopy Cloud',
      ...(options.send && { send: options.send }),
    });
  const handler = createCredentialValidateHandler({
    linear: { validate },
    ...(cloud &&
      cloudPort && {
        cloudAccount: {
          validate: async (
            secret,
            probeOptions,
          ): Promise<CredentialProbeOutcome> =>
            options.egressPolicy.profile === 'local-only' &&
            (await isBlockedByEgress(
              cloud.baseUrl,
              options.dataRoot,
              options.egressPolicy,
            ))
              ? {
                  kind: 'not-configured',
                  cause: new Error('Cloud egress is blocked by local-only.'),
                }
              : cloudPort.validate(secret, probeOptions),
        },
      }),
  });
  return defineRuntimeModule({
    name: 'core.integration.credentialValidate',
    plane: 'core',
    definitions: { queries: {}, instructions: DEFINITIONS, streams: {} },
    handlers: {
      queries: {},
      instructions: {
        'core.integration.credential.validate': async (params, context) => {
          const gateway = options.gateway;
          if (
            params.credentialKind === 'modelGateway.apiKey' &&
            gateway &&
            context.caller.grants.includes(LOCAL_MODEL_GATEWAY_READ)
          ) {
            const held = gateway.custody;
            const custody: GatewayValidationCustody | undefined = held && {
              served: held.served,
              authorize: (input) => held.authorize(input),
              probe: (probeParams, signal) =>
                held.probe(probeParams, { ...context, signal }),
              readDevice: () => held.readDevice(),
            };
            const validateGateway = createCredentialValidateHandler({
              modelGateway: createDaemonGatewayValidationPort(
                {
                  readAccount: () => gateway.readAccount(),
                  readDeviceFile: () =>
                    readDeviceGateway(gateway.secureDataRoot),
                  send: options.send ?? globalThis.fetch,
                  isBlocked: (url, configured) =>
                    isGatewayValidateBlocked(
                      url,
                      configured,
                      options.dataRoot,
                      options.egressPolicy,
                    ),
                  ...(custody && { custody }),
                },
                params.provisionalDeviceOrganizationId,
              ),
            });
            return validateGateway(params, context);
          }
          const result = await handler(params, context);
          if (
            params.credentialKind === 'canopyCloud.apiKey' &&
            params.includeCloudStatus
          )
            return result;
          if (!result.cloudStatus) return result;
          const verdict = { ...result };
          delete verdict.cloudStatus;
          return verdict;
        },
      },
      streams: {},
    },
    schemaRevisions: {
      'core.integration.credential.validate': options.gateway
        ? GATEWAY_VALIDATE_REVISION
        : CORE_INTEGRATION_CREDENTIAL_VALIDATE_SCHEMA_REVISION,
    },
  });
}
