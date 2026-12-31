import {
  CanopyCloudClientError,
  isTransientCanopyCloudFailure,
  requestCanopyCloudJson,
} from '../canopy-cloud/client';
import type { CloudProjectBindingFailure } from './cloud-project-binding';
import type { CloudProjectTransport } from './cloud-project-client';

export const cloudProjectTransport: CloudProjectTransport = (
  path,
  init,
  context,
) =>
  requestCanopyCloudJson(path, {
    ...(init?.method === undefined ? {} : { method: init.method }),
    ...(init?.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    ...(context === undefined
      ? {}
      : {
          credentialContext: context.credentials,
          beforeRequest: context.beforeRequest,
        }),
  });

export function cloudProjectFailure(
  error: unknown,
): CloudProjectBindingFailure {
  if (!(error instanceof CanopyCloudClientError)) return { transient: false };
  return {
    ...(error.status === undefined ? {} : { status: error.status }),
    ...(error.serverCode === undefined ? {} : { code: error.serverCode }),
    ...(error.serverReason === undefined ? {} : { reason: error.serverReason }),
    transient: isTransientCanopyCloudFailure(error),
  };
}
