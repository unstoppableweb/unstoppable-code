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

export interface WebWorkflows {
  readonly connection: WebCoreConnectionSnapshot;
  readonly invoker: CoreCoworkInvoker | null;
  readonly runs: CloudPipelineRunsStore | null;
  readonly controlKeys: CloudRunControlKeys;
}

const CONNECTING: WebCoreConnectionSnapshot = {
  state: 'connecting',
  authorityId: null,
  generation: 0,
  error: null,
};

const UNAVAILABLE: WebCoreConnectionSnapshot = {
  ...CONNECTING,
  state: 'offline',
};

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
  const connection = useWebCoreConnection({
    enabled: cloudAgentsEnabled,
    accountKey,
    authGeneration,
  });
  const snapshot = useConnectionSnapshot(
    connection,
    cloudAgentsEnabled ? CONNECTING : UNAVAILABLE,
  );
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
  const closed = snapshot.state === 'closed';
  const current =
    owned !== undefined && owned.connection === connection && !closed
      ? owned
      : null;
  const runs = current?.runs ?? null;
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
