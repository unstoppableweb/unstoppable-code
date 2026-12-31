import {
  CoreCoworkRequestError,
  type CoreCoworkInvoker,
  type CoreCoworkStream,
} from '@canopy/app-state/core-cowork';
import type {
  CanopyCoreRelayApi,
  CanopyCoreRelayAuthority,
} from '../../../shared/canopy-core-relay';

const AUTHORITY: CanopyCoreRelayAuthority = 'web-core';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export function createRelayCoreCoworkInvoker(
  relay: CanopyCoreRelayApi,
): CoreCoworkInvoker {
  return {
    request: (method, params) =>
      relay.invoke({ kind: 'request', method, params, authority: AUTHORITY }),

    openStream: async (method, params): Promise<CoreCoworkStream> => {
      const opened = await relay.invoke({
        kind: 'openStream',
        method,
        params,
        authority: AUTHORITY,
      });
      if (!opened.ok) throw new CoreCoworkRequestError(opened.error);
      const subscriptionId =
        isRecord(opened.value) &&
        typeof opened.value.subscriptionId === 'string'
          ? opened.value.subscriptionId
          : null;
      if (subscriptionId === null)
        throw new CoreCoworkRequestError({
          kind: 'internal',
          message: 'The relay returned an invalid stream.',
          retry: { kind: 'never' },
        });
      let closed = false;
      return {
        next: async () => {
          for (;;) {
            if (closed) return { done: true };
            const read = await relay.invoke({
              kind: 'readStream',
              subscriptionId,
              authority: AUTHORITY,
            });
            if (read.ok)
              return read.value === null
                ? { done: true }
                : { done: false, value: read.value };
            if (read.error.kind === 'deadline_exceeded') continue;
            return {
              done: false,
              value: { kind: 'end', outcome: 'error', error: read.error },
            };
          }
        },
        close: async () => {
          if (closed) return;
          closed = true;
          await relay.invoke({
            kind: 'closeStream',
            subscriptionId,
            authority: AUTHORITY,
          });
        },
      };
    },
  };
}
