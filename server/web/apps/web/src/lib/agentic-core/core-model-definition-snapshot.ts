import { getCoreFacade } from '@/lib/agentic-core/core-facade';
import type { CoreModelDefinition } from '@/lib/agentic-core/types';

// A browser bootstrap requests every owned chat transcript plus the picker
// catalog in parallel. All of those reads need the same global Core model
// definitions, which change far less frequently than the chats themselves.
// Keep the snapshot short-lived while deduplicating both concurrent and
// immediately adjacent requests in one server process.
const CORE_MODEL_DEFINITION_SNAPSHOT_TTL_MS = 5_000;

interface CoreModelDefinitionSnapshot {
  readonly definitions: readonly CoreModelDefinition[];
  readonly expiresAtMs: number;
}

let snapshot: CoreModelDefinitionSnapshot | undefined;
let inFlight: Promise<readonly CoreModelDefinition[]> | undefined;

export function loadCoreModelDefinitionSnapshot(options?: {
  readonly signal?: AbortSignal;
}): Promise<readonly CoreModelDefinition[]> {
  // A cancellation-scoped caller owns the lifetime of its Core request. Do
  // not let it cancel a process-wide in-flight read, or reuse a read that can
  // no longer honor its signal.
  if (options?.signal !== undefined) {
    return getCoreFacade().listModelDefinitions(options);
  }
  const now = Date.now();
  if (snapshot !== undefined && snapshot.expiresAtMs > now) {
    return Promise.resolve(snapshot.definitions);
  }
  if (inFlight !== undefined) return inFlight;

  const pending = getCoreFacade()
    .listModelDefinitions()
    .then((definitions) => {
      snapshot = {
        definitions,
        expiresAtMs: Date.now() + CORE_MODEL_DEFINITION_SNAPSHOT_TTL_MS,
      };
      return definitions;
    });
  inFlight = pending;
  const clearInFlight = (): void => {
    if (inFlight === pending) inFlight = undefined;
  };
  // A rejection must clear the dedupe slot without creating a detached
  // rejected `finally()` promise that Node would report as unhandled.
  void pending.then(clearInFlight, clearInFlight);
  return pending;
}
