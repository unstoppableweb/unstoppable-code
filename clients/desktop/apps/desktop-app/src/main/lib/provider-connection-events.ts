import { classifyConnectionFailure as classifyProviderConnectionFailure } from '@canopy/core-runtime/node/ollama/model-entries';

export const CONNECTION_PROVIDERS = [
  'claude',
  'codex',
  'cursor',
  'copilot',
  'opencode',
  'ollama',
  'model_gateway',
] as const;
export type ConnectionProvider = (typeof CONNECTION_PROVIDERS)[number];
export type ConnectionMethod =
  | 'native_login'
  | 'api_key'
  | 'local'
  | 'provider_runtime';
export type ConnectionSource = 'at_startup' | 'in_app' | 'external_change';
export type ConnectionFailureReason =
  | 'authentication'
  | 'network'
  | 'timeout'
  | 'cancelled'
  | 'runtime_unavailable'
  | 'storage'
  | 'other';
export interface ProviderConnectionEvent {
  provider: ConnectionProvider;
  connectionMethod: ConnectionMethod;
  connectSource: ConnectionSource;
  failureReason?: ConnectionFailureReason;
}

type Listener = (event: ProviderConnectionEvent) => void;
const listeners = new Set<Listener>();
const connections = new Map<
  string,
  {
    fingerprint: string | null;
    event: ProviderConnectionEvent;
  }
>();

function deliver(listener: Listener, event: ProviderConnectionEvent): void {
  try {
    listener(event);
  } catch {}
}

function publish(event: ProviderConnectionEvent): void {
  for (const listener of Array.from(listeners)) deliver(listener, event);
}

export function subscribeProviderConnections(listener: Listener): () => void {
  listeners.add(listener);
  for (const connection of Array.from(connections.values())) {
    if (connection.fingerprint !== null)
      deliver(listener, { ...connection.event, connectSource: 'at_startup' });
  }
  return (): void => {
    listeners.delete(listener);
  };
}

export function observeProviderConnection(options: {
  provider: ConnectionProvider;
  connectionMethod: ConnectionMethod;
  fingerprint: string | null;
  scope?: string;
  via: 'read' | 'in_app';
  baselineOnly?: boolean;
}): void {
  const key = `${options.provider}:${options.scope ?? ''}`;
  const previous = connections.get(key);
  if (previous?.fingerprint === options.fingerprint) return;
  const event: ProviderConnectionEvent = {
    provider: options.provider,
    connectionMethod: options.connectionMethod,
    connectSource: options.baselineOnly
      ? 'at_startup'
      : options.via === 'in_app'
        ? 'in_app'
        : previous === undefined
          ? 'at_startup'
          : 'external_change',
  };
  connections.set(key, { fingerprint: options.fingerprint, event });
  if (options.fingerprint !== null) publish(event);
}

export function recordProviderConnectionFailure(
  provider: ConnectionProvider,
  connectionMethod: ConnectionMethod,
  failureReason: ConnectionFailureReason,
): void {
  publish({
    provider,
    connectionMethod,
    connectSource: 'in_app',
    failureReason,
  });
}

export const classifyConnectionFailure: (
  error: unknown,
  signal?: AbortSignal,
) => ConnectionFailureReason = classifyProviderConnectionFailure;

export async function withProviderConnectionAttempt<T>(
  provider: ConnectionProvider,
  connectionMethod: ConnectionMethod,
  signal: AbortSignal | undefined,
  run: () => Promise<T>,
): Promise<T> {
  try {
    return await run();
  } catch (error) {
    try {
      recordProviderConnectionFailure(
        provider,
        connectionMethod,
        classifyConnectionFailure(error, signal),
      );
    } catch {}
    throw error;
  }
}
