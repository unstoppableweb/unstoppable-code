import 'server-only';
import type { CanopyWorkspaceScope } from '@canopy/protocol/canopy-core';
import type { WebCoreSession } from '@/lib/web-core/connections';
import { WebCoreError } from '@/lib/web-core/operations';
import { loggerFor } from '@/lib/logger';
import { cloudReadAdmission } from './cloud-read-context';
import type { CloudMemoryAdmission } from './cloud-memory-policy';

const logger = loggerFor('cloud-memory-counts');
export type CloudMemoryOperation = 'search' | 'read' | 'save';

/** Fixed enums and numeric aggregates only. Never accept metadata or errors. */
function record(input: {
  operation: CloudMemoryOperation;
  engine: CloudMemoryAdmission['engine'];
  outcome: 'success' | 'refusal' | 'error';
  started: number;
  inputBytes: number;
  outputBytes: number;
}): void {
  const elapsed = performance.now() - input.started;
  try {
    logger.info('cloud_memory.operation', {
      operation: input.operation,
      engine: input.engine,
      outcome: input.outcome,
      count: 1,
      latencyBucket:
        elapsed < 100
          ? 'lt_100ms'
          : elapsed < 1000
            ? 'lt_1s'
            : elapsed < 5000
              ? 'lt_5s'
              : 'gte_5s',
      inputBytes: input.inputBytes,
      outputBytes: input.outputBytes,
      // These operations invoke no model. Consolidation/provider spend is a
      // separate aggregate source; do not attribute it to a chat/tool call.
      modelCostMicrounits: 0,
    });
  } catch {
    // Observability availability must not change an operation's result.
  }
}

export async function observeCloudMemoryOperation<T>(input: {
  operation: CloudMemoryOperation;
  session: WebCoreSession;
  scope: CanopyWorkspaceScope;
  inputBytes: number;
  run: () => Promise<T>;
}): Promise<T> {
  const started = performance.now();
  let engine: CloudMemoryAdmission['engine'] = 'unknown';
  try {
    engine = (await cloudReadAdmission(input.session, input.scope)).engine;
  } catch {
    // The actual operation still performs and reports its authorization.
  }
  try {
    const result = await input.run();
    record({
      ...input,
      engine,
      started,
      outcome: 'success',
      outputBytes: Buffer.byteLength(JSON.stringify(result) ?? ''),
    });
    return result;
  } catch (error) {
    record({
      ...input,
      engine,
      started,
      outcome:
        error instanceof WebCoreError && error.payload.kind !== 'unavailable'
          ? 'refusal'
          : 'error',
      outputBytes: 0,
    });
    throw error;
  }
}

/** A known memory call filtered out before dispatch; discovery is excluded. */
export async function recordCloudMemoryRefusal(input: {
  operation: CloudMemoryOperation;
  session: WebCoreSession;
  scope: CanopyWorkspaceScope;
  inputBytes: number;
  started: number;
}): Promise<void> {
  const started = input.started;
  let engine: CloudMemoryAdmission['engine'] = 'unknown';
  try {
    engine = (await cloudReadAdmission(input.session, input.scope)).engine;
  } catch {
    /* unavailable engine evidence stays unknown */
  }
  record({ ...input, engine, started, outcome: 'refusal', outputBytes: 0 });
}
