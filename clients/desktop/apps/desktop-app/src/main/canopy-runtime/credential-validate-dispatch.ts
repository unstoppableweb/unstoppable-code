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

/*
 * The `core.integration.credential.validate` projections behind
 * `settings:validate-canopy-cloud-api-key` and
 * `model-gateway:validate-credential` (CAN-8608). Each call holds only the
 * write grant and returns the legacy value its probe captured, byte for byte.
 * Input the operation's params refuse keeps the legacy path, so no legacy
 * input becomes `invalid_argument`.
 */

/** Where a projection dispatches, resolved only once it dispatches. */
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

/** The desktop main process's own route, for callers without an IPC event. */
export function desktopCredentialValidateRoute(): CredentialValidateRoute {
  return {
    dispatcher: getDesktopCanopyRuntime,
    caller: () => DESKTOP_MAIN_CALLER,
  };
}

// The in-process binding keeps the host's error as the runtime cause; the
// legacy channels surfaced that error itself.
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

/**
 * `settings:validate-canopy-cloud-api-key` and App Advisor's key check:
 * `secret` is the trimmed candidate, and without one the stored key is
 * probed. A candidate over the operation's cap keeps `legacy`.
 */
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

// IPC input is unvalidated: a missing object stays for the legacy path to refuse.
function field(input: unknown, name: string): unknown {
  return typeof input === 'object' && input !== null
    ? Reflect.get(input, name)
    : undefined;
}

/**
 * `model-gateway:validate-credential`. Input outside the params, including a
 * non-string key, keeps `legacy` and its raw errors.
 */
export async function validateModelGatewayCredentialForIpc(
  route: CredentialValidateRoute,
  input: ModelGatewayCredentialInput,
  legacy: (
    input: ModelGatewayCredentialInput,
  ) => Promise<ModelGatewayCredentialValidation>,
): Promise<ModelGatewayCredentialValidation> {
  const params = CoreIntegrationCredentialValidateParamsSchema.safeParse({
    credentialKind: 'modelGateway.apiKey',
    organizationId: field(input, 'organizationId'),
    baseUrl: field(input, 'baseUrl'),
    secret: field(input, 'apiKey'),
    // The gateway in the owner's list, when the renderer names one.
    ...(field(input, 'gatewayId') === undefined
      ? {}
      : { gatewayId: field(input, 'gatewayId') }),
  });
  if (!params.success) return legacy(input);
  return dispatchForLegacy(route, params.data, (dispatch) =>
    captureCredentialForLegacyIpc('modelGateway', dispatch),
  );
}
