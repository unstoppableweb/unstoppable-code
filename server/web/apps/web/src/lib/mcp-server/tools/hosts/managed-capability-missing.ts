import type { ManagedHostRoute } from '../../host-tool';
import { toolError, toolErrorResult, type ToolError } from '../../tool-errors';

type HostInput = { host: string } & Record<string, unknown>;
type HostOutput = Record<string, unknown>;

function unavailable(): ToolError {
  return toolError(
    'capability_missing',
    'This capability is not available on this host yet.',
  );
}

/** A supported route that fails closed with a typed capability refusal. */
export function managedCapabilityMissingRoute<
  I extends HostInput,
  O extends HostOutput,
>(): ManagedHostRoute<I, O> {
  return {
    managed: async () => ({ ok: false, error: unavailable() }),
    managedPrepare: async () => ({ ok: false, error: unavailable() }),
    managedAuthorizeCollection: async () => ({
      ok: false,
      error: unavailable(),
    }),
    managedReconcile: async () => toolErrorResult(unavailable()),
  };
}
