import { createCanopyDispatcher } from '@canopy/core-runtime';
import { WORKER_CODE_GRAPH_READ_QUERY_DEFINITIONS } from '@canopy/protocol/canopy-core';
import {
  createWorkerCodeGraphReadAdapter,
  type DesktopCodeGraphReadHandlers,
} from '../../canopy-runtime/worker-code-graph-read-adapter';
import { setCodeGraphReadDispatcherForTests } from '../../code-graph/graph-reads';

// Snapshot export and import are core-daemon's alone (CAN-9905).
const {
  'worker.codeGraph.snapshot.export': snapshotExport,
  ...DESKTOP_CODE_GRAPH_READ_QUERY_DEFINITIONS
} = WORKER_CODE_GRAPH_READ_QUERY_DEFINITIONS;
void snapshotExport;

/**
 * Routes Electron main's code-graph reads through a dispatcher over the real
 * `worker.codeGraph` definitions and adapter, as the desktop runtime does,
 * without composing the whole runtime. Returns the uninstall.
 */
export function installCodeGraphReadDispatcherForTests(
  adapter: DesktopCodeGraphReadHandlers = createWorkerCodeGraphReadAdapter(),
): () => void {
  const dispatcher = createCanopyDispatcher({
    profile: 'worker',
    definitions: {
      queries: DESKTOP_CODE_GRAPH_READ_QUERY_DEFINITIONS,
      instructions: {},
      streams: {},
    },
    handlers: {
      queries: adapter.queries,
      instructions: adapter.instructions,
      streams: {},
    },
  });
  // The helper's dispatcher serves only the code-graph subset of the desktop's.
  setCodeGraphReadDispatcherForTests(dispatcher);
  return () => setCodeGraphReadDispatcherForTests(null);
}
