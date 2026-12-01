'use client';

import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type JSX,
  type ReactNode,
} from 'react';
import {
  createCloudPipelineRunsStore,
  type CloudPipelineRunsStore,
  type CloudRunControlKeys,
} from '@canopy/app-state/cloud-pipeline-runs';
import type { CoreCoworkInvoker } from '@canopy/app-state/core-cowork';
import type {
  WebCoreConnection,
  WebCoreConnectionSnapshot,
} from '@/lib/web-core-client/web-core-connection';
import { useWebCoreConnection } from '@/components/chat/use-web-core-connection';

/**
 * The web Workflows page's cloud runs (CAN-6341): one web core connection
 * (CAN-6091) and one shared cloud runs store (CAN-6326) for the signed-in
 * account, held by the Workflows layout so the Runs list and a run's detail
 * share them across client navigation. The layout keys this provider by
 * account and auth generation, so nothing from another account or session
 * is ever shown. A sign-out in any tab closes the connection, and a closed
 * connection drops the runs it read.
 */
export interface WebWorkflows {
  /** The connection's state; calls fail until it is online. */
  readonly connection: WebCoreConnectionSnapshot;
  /** Calls the web core; null until the connection opened, and once closed. */
  readonly invoker: CoreCoworkInvoker | null;
  /**
   * The account's cloud runs; null until the connection opened, and once
   * closed.
   */
  readonly runs: CloudPipelineRunsStore | null;
  /**
   * Every control's request id, shared by the rows and the run's detail, so
   * a control sent again after a lost answer replays instead of acting twice.
   */
  readonly controlKeys: CloudRunControlKeys;
}

const CONNECTING: WebCoreConnectionSnapshot = {
  state: 'connecting',
  authorityId: null,
  generation: 0,
  error: null,
};

/**
 * Without cloud agents no connection opens (CAN-6924): the page reads as
 * offline, as it did while the connection retried the route's 404.
 */
const UNAVAILABLE: WebCoreConnectionSnapshot = {
  ...CONNECTING,
  state: 'offline',
};

/** Nothing can be sent before the connection opens. */
const NO_CONTROL_KEYS: CloudRunControlKeys = new Map();

const WebWorkflowsContext = createContext<WebWorkflows | null>(null);

function useConnectionSnapshot(
  connection: WebCoreConnection | null,
  idle: WebCoreConnectionSnapshot,
): WebCoreConnectionSnapshot {
  return useSyncExternalStore(
    (listener) => connection?.subscribe(listener) ?? ((): void => {}),
    () => connection?.getSnapshot() ?? idle,
    () => idle,
  );
}

export function WebWorkflowsProvider({
  accountKey,
  authGeneration,
  cloudAgentsEnabled,
  children,
}: {
  readonly accountKey: string;
  readonly authGeneration: string;
  readonly cloudAgentsEnabled: boolean;
  readonly children: ReactNode;
}): JSX.Element {
  // Without cloud agents the connection route 404s, which never ends the
  // connection: it would retry its open forever.
  const connection = useWebCoreConnection({
    enabled: cloudAgentsEnabled,
    accountKey,
    authGeneration,
  });
  const snapshot = useConnectionSnapshot(
    connection,
    cloudAgentsEnabled ? CONNECTING : UNAVAILABLE,
  );
  // The list and the control keys belong to the connection's account and
  // session; a new connection starts both empty. Allocated in the committed
  // effect: Strict Mode replays effects, and a disposed list stays stopped.
  const [owned, setOwned] = useState<{
    readonly connection: WebCoreConnection;
    readonly runs: CloudPipelineRunsStore;
    readonly controlKeys: CloudRunControlKeys;
  }>();
  useEffect(() => {
    if (connection === null) return undefined;
    const runs = createCloudPipelineRunsStore({ invoker: connection.invoker });
    // eslint-disable-next-line react-hooks/set-state-in-effect -- publish the newly owned resource after setup
    setOwned({ connection, runs, controlKeys: new Map() });
    return (): void => runs.dispose();
  }, [connection]);
  // A closed connection never reopens: its account signed out, or the page
  // left. What it read is no longer shown.
  const closed = snapshot.state === 'closed';
  const current =
    owned !== undefined && owned.connection === connection && !closed
      ? owned
      : null;
  const runs = current?.runs ?? null;
  // Each new connection may have missed changes: read the list again. The
  // first one is read by whoever retains the list.
  const online = snapshot.state === 'online';
  const generation = snapshot.generation;
  useEffect(() => {
    if (runs !== null && online && generation > 1) void runs.refresh();
  }, [runs, online, generation]);
  const value = useMemo(
    (): WebWorkflows => ({
      connection: snapshot,
      invoker: current?.connection.invoker ?? null,
      runs,
      controlKeys: current?.controlKeys ?? NO_CONTROL_KEYS,
    }),
    [current, runs, snapshot],
  );
  return (
    <WebWorkflowsContext.Provider value={value}>
      {children}
    </WebWorkflowsContext.Provider>
  );
}

export function useWebWorkflows(): WebWorkflows {
  const value = useContext(WebWorkflowsContext);
  if (value === null)
    throw new Error('useWebWorkflows needs a WebWorkflowsProvider.');
  return value;
}
