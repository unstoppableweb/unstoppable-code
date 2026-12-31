import { getCoreFacade } from '@/lib/agentic-core/core-facade';
import type { CoreModelDefinition } from '@/lib/agentic-core/types';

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
  void pending.then(clearInFlight, clearInFlight);
  return pending;
}
