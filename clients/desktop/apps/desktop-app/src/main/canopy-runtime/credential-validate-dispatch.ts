import type {
  CanopyServerStatus,
  ModelGatewayCredentialInput,
  ModelGatewayCredentialValidation,
} from '@canopy/desktop-shared/types';
import {
  CORE_INTEGRATION_GRANTS,
  CoreIntegrationCredentialValidateParamsSchema,
  type CanopyCallerDescriptor,
  type CoreIntegrationCredentialValidateParams,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  captureCredentialForLegacyIpc,
  type CoreIntegrationDispatcher,
} from './core-integration-adapter';
import { getDesktopCanopyRuntime } from './desktop-runtime-access';
import { LOCAL_DESKTOP_AUTHORITY_ID } from './desktop-runtime-identity';
import type { LazyCaller } from './github-pull-request-dispatch';

export interface CredentialValidateRoute {
  readonly dispatcher: () => CoreIntegrationDispatcher;
  readonly caller: LazyCaller;
}

const DESKTOP_MAIN_CALLER: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-main-credential-validate',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'desktop',
  grants: [CORE_INTEGRATION_GRANTS.write],
};

export function desktopCredentialValidateRoute(): CredentialValidateRoute {
  return {
    dispatcher: getDesktopCanopyRuntime,
    caller: () => DESKTOP_MAIN_CALLER,
  };
}

function legacyError(error: unknown): unknown {
  return error instanceof CanopyOperationError &&
    error.runtimeCause !== undefined
    ? error.runtimeCause
    : error;
}

async function dispatchForLegacy<Legacy>(
  route: CredentialValidateRoute,
  params: CoreIntegrationCredentialValidateParams,
  capture: (dispatch: () => Promise<unknown>) => Promise<Legacy>,
): Promise<Legacy> {
  try {
    return await capture(() =>
      route
        .dispatcher()
        .instruction('core.integration.credential.validate', params, {
          caller: {
            ...route.caller(),
            grants: [CORE_INTEGRATION_GRANTS.write],
          },
        }),
    );
  } catch (error) {
    throw legacyError(error);
  }
}

export async function validateCanopyCloudApiKeyThroughCore(
  route: CredentialValidateRoute,
  secret: string | undefined,
  legacy: (secret: string | undefined) => Promise<CanopyServerStatus>,
): Promise<CanopyServerStatus> {
  const params = CoreIntegrationCredentialValidateParamsSchema.safeParse({
    credentialKind: 'canopyCloud.apiKey',
    ...(secret === undefined ? {} : { secret }),
  });
  if (!params.success) return legacy(secret);
  return dispatchForLegacy(route, params.data, (dispatch) =>
    captureCredentialForLegacyIpc('canopyCloud', dispatch),
  );
}

function field(input: unknown, name: string): unknown {
  return typeof input === 'object' && input !== null
    ? Reflect.get(input, name)
    : undefined;
}

export async function validateModelGatewayCredentialForIpc(
  route: CredentialValidateRoute,
  input: ModelGatewayCredentialInput,
): Promise<ModelGatewayCredentialValidation> {
  const params = CoreIntegrationCredentialValidateParamsSchema.safeParse({
    credentialKind: 'modelGateway.apiKey',
    organizationId: field(input, 'organizationId'),
    baseUrl: field(input, 'baseUrl'),
    secret: field(input, 'apiKey'),
    ...(field(input, 'gatewayId') === undefined
      ? {}
      : { gatewayId: field(input, 'gatewayId') }),
  });
  if (!params.success)
    return { valid: false, error: 'Unable to reach the AI gateway.' };
  return dispatchForLegacy(route, params.data, (dispatch) =>
    captureCredentialForLegacyIpc('modelGateway', dispatch),
  );
}
