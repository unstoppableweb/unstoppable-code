import type { Server } from 'node:net';
import {
  connectionHolders,
  loopbackOwnerLookupAvailable,
} from '@canopy/core-platform/loopback-listeners';
import type {
  DialedConnection,
  LoopbackListenerOwner,
  TunnelDialerHostDeps,
} from '@canopy/core-runtime/node/loopback-tunnel';
import {
  DEFAULT_MCP_PROXY_PORT,
  DEFAULT_OLLAMA_SERVER_PORT,
} from '@canopy/desktop-shared/types';

const FIXED_CANOPY_PORTS: ReadonlySet<number> = new Set([
  DEFAULT_MCP_PROXY_PORT,
  DEFAULT_OLLAMA_SERVER_PORT,
]);

type Reservation = symbol;

const reservedPorts = new Map<number, Set<Reservation>>();

function release(port: number, reservation: Reservation): void {
  const reservations = reservedPorts.get(port);
  if (!reservations) return;
  reservations.delete(reservation);
  if (reservations.size === 0) reservedPorts.delete(port);
}

export function reserveLoopbackPort(port: number): () => void {
  const reservation: Reservation = Symbol('reservation');
  const reservations = reservedPorts.get(port) ?? new Set<Reservation>();
  reservations.add(reservation);
  reservedPorts.set(port, reservations);
  return () => release(port, reservation);
}

export function reserveServerPort(server: Server): void {
  server.once('listening', () => {
    const address = server.address();
    if (address === null || typeof address === 'string') return;
    server.once('close', reserveLoopbackPort(address.port));
  });
}

export type CanopyPortSource = (
  signal?: AbortSignal,
) => readonly number[] | Promise<readonly number[]>;

const portSources = new Set<CanopyPortSource>();

export function registerCanopyPorts(source: CanopyPortSource): () => void {
  portSources.add(source);
  return () => portSources.delete(source);
}

async function settledLists(
  sources: ReadonlySet<CanopyPortSource | CanopyProcessSource>,
  signal: AbortSignal | undefined,
): Promise<Array<readonly number[]>> {
  const results = await Promise.allSettled(
    Array.from(sources, (source) =>
      Promise.resolve().then(() => source(signal)),
    ),
  );
  const lists: Array<readonly number[]> = [];
  for (const result of results) {
    if (result.status === 'rejected')
      throw new Error('A source of Canopy ports or processes failed.');
    lists.push(result.value);
  }
  return lists;
}

async function sourcedPort(
  port: number,
  signal?: AbortSignal,
): Promise<boolean> {
  const lists = await settledLists(portSources, signal);
  return lists.some((list) => list.includes(port));
}

export function isReservedLoopbackPort(port: number): boolean {
  return FIXED_CANOPY_PORTS.has(port) || reservedPorts.has(port);
}

export type CanopyProcessSource = (
  signal?: AbortSignal,
) => readonly number[] | Promise<readonly number[]>;

const processSources = new Set<CanopyProcessSource>();

export function registerCanopyProcesses(
  source: CanopyProcessSource,
): () => void {
  processSources.add(source);
  return () => processSources.delete(source);
}

export function registerCanopyProcess(pid: number): () => void {
  return registerCanopyProcesses(() => [pid]);
}

async function canopyProcessIds(signal?: AbortSignal): Promise<Set<number>> {
  const pids = new Set<number>([process.pid]);
  const lists = await settledLists(processSources, signal);
  for (const list of lists) for (const pid of list) pids.add(pid);
  return pids;
}

export interface CanopyListenerFacts {
  readonly reserved: boolean;
  readonly processIds: readonly number[];
}

export async function canopyListenerFacts(
  port: number,
  signal?: AbortSignal,
): Promise<CanopyListenerFacts> {
  if (isReservedLoopbackPort(port)) return { reserved: true, processIds: [] };
  const [sourced, processIds] = await Promise.all([
    sourcedPort(port, signal),
    canopyProcessIds(signal),
  ]);
  return {
    reserved: sourced,
    processIds: Array.from(processIds),
  };
}

const canopyOwnedUntil = new Map<number, number>();
const DENIAL_CACHE_MS = 5_000;

async function lookUpOwner(
  connection: DialedConnection,
  signal: AbortSignal | undefined,
): Promise<LoopbackListenerOwner> {
  const { port } = connection;
  const abandoned = (): boolean => signal?.aborted === true;
  try {
    if (await sourcedPort(port, signal)) return 'canopy';
  } catch {
    return 'unknown';
  }
  if (abandoned()) return 'unknown';
  if (!(await loopbackOwnerLookupAvailable())) return 'unavailable';
  let canopy: Set<number>;
  try {
    canopy = await canopyProcessIds(signal);
  } catch {
    return 'unknown';
  }
  if (abandoned()) return 'unknown';
  const holders = await connectionHolders(connection, canopy, signal).catch(
    () => null,
  );
  if (holders === null || holders.size === 0) return 'unknown';
  for (const pid of holders) if (canopy.has(pid)) return 'canopy';
  return 'other';
}

export async function loopbackListenerOwner(
  connection: DialedConnection,
  signal?: AbortSignal,
): Promise<LoopbackListenerOwner> {
  const { port } = connection;
  if (isReservedLoopbackPort(port)) return 'canopy';
  const cachedUntil = canopyOwnedUntil.get(port);
  if (cachedUntil !== undefined) {
    if (cachedUntil > Date.now()) return 'canopy';
    canopyOwnedUntil.delete(port);
  }
  const owner = await lookUpOwner(connection, signal);
  if (owner === 'canopy')
    canopyOwnedUntil.set(port, Date.now() + DENIAL_CACHE_MS);
  return owner;
}

export const MAIN_TUNNEL_LISTENERS: Pick<
  TunnelDialerHostDeps,
  'isReservedPort' | 'listenerOwner'
> = {
  isReservedPort: isReservedLoopbackPort,
  listenerOwner: loopbackListenerOwner,
};
