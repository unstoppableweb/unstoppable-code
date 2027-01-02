import { lookup } from 'node:dns/promises';
import { BlockList } from 'node:net';
import { networkInterfaces, type NetworkInterfaceInfo } from 'node:os';
import {
  classifyAddress,
  isLoopbackName,
  parseAddressLiteral,
  type TunnelAddress,
} from '@canopy/core-runtime/node/loopback-tunnel';

export type PreviewDestination =
  | { kind: 'tunnel'; host: string; port: number }
  | { kind: 'direct'; addresses: readonly TunnelAddress[]; port: number }
  | { kind: 'refuse'; reason: PreviewRefusal };

export type PreviewRefusal = 'local-network' | 'not-allowed' | 'not-found';

export interface PreviewDestinationDeps {
  lookup(name: string): Promise<readonly TunnelAddress[]>;
  interfaces(): NodeJS.Dict<NetworkInterfaceInfo[]>;
}

export function previewDestinationDeps(): PreviewDestinationDeps {
  return {
    lookup: async (name) =>
      (await lookup(name, { all: true, order: 'verbatim' })).flatMap(
        (entry): TunnelAddress[] =>
          entry.family === 4 || entry.family === 6
            ? [{ address: entry.address, family: entry.family }]
            : [],
      ),
    interfaces: () => networkInterfaces(),
  };
}

export function parseAuthority(
  authority: string,
): { host: string; port: number } | null {
  const match = /^(\[[0-9a-fA-F:.%]+\]|[^:[\]]+):(\d{1,5})$/.exec(authority);
  if (!match?.[1] || !match[2]) return null;
  const port = Number(match[2]);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) return null;
  return { host: match[1], port };
}

export function urlPort(url: URL): number | null {
  if (url.port !== '') return Number(url.port);
  switch (url.protocol) {
    case 'http:':
    case 'ws:':
      return 80;
    case 'https:':
    case 'wss:':
      return 443;
    default:
      return null;
  }
}

function withoutTrailingDots(name: string): string {
  return name.toLowerCase().replace(/\.+$/, '');
}

export function pairedLoopbackHost(host: string): string | null {
  const literal = parseAddressLiteral(host);
  if (literal) {
    const kind = classifyAddress(literal);
    if (kind === 'loopback') return literal.address;
    if (literal.address === '0.0.0.0') return '127.0.0.1';
    if (literal.family === 6 && kind === 'unspecified') return '::1';
    return null;
  }
  return isLoopbackName(host) ? withoutTrailingDots(host) : null;
}

function onThisComputersNetwork(
  address: TunnelAddress,
  interfaces: NodeJS.Dict<NetworkInterfaceInfo[]>,
): boolean {
  const list = new BlockList();
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries ?? []) {
      if (entry.internal || entry.cidr === null) continue;
      const [network, prefix] = entry.cidr.split('/');
      const bits = Number(prefix);
      if (network === undefined || !Number.isInteger(bits)) continue;
      const type = entry.family === 'IPv4' ? 'ipv4' : 'ipv6';
      try {
        list.addSubnet(network.replace(/%.*$/, ''), bits, type);
        list.addAddress(entry.address.replace(/%.*$/, ''), type);
      } catch {}
    }
  }
  return list.check(address.address, address.family === 4 ? 'ipv4' : 'ipv6');
}

function publicAndOffNetwork(
  address: TunnelAddress,
  interfaces: NodeJS.Dict<NetworkInterfaceInfo[]>,
): boolean {
  return (
    classifyAddress(address) === 'public' &&
    !onThisComputersNetwork(address, interfaces)
  );
}

export async function classifyPreviewDestination(
  host: string,
  port: number,
  deps: PreviewDestinationDeps,
): Promise<PreviewDestination> {
  const loopback = pairedLoopbackHost(host);
  if (loopback !== null) return { kind: 'tunnel', host: loopback, port };
  const literal = parseAddressLiteral(host);
  if (literal) {
    if (publicAndOffNetwork(literal, deps.interfaces()))
      return { kind: 'direct', addresses: [literal], port };
    return { kind: 'refuse', reason: refusalFor(literal) };
  }
  const name = withoutTrailingDots(host);
  if (!name.includes('.') || name.endsWith('.local'))
    return { kind: 'refuse', reason: 'local-network' };
  let answers: readonly TunnelAddress[];
  try {
    answers = await deps.lookup(name);
  } catch {
    return { kind: 'refuse', reason: 'not-found' };
  }
  if (answers.length === 0) return { kind: 'refuse', reason: 'not-found' };
  const interfaces = deps.interfaces();
  for (const answer of answers) {
    if (!publicAndOffNetwork(answer, interfaces))
      return { kind: 'refuse', reason: refusalFor(answer) };
  }
  return { kind: 'direct', addresses: answers, port };
}

function refusalFor(address: TunnelAddress): PreviewRefusal {
  switch (classifyAddress(address)) {
    case 'private':
    case 'public':
      return 'local-network';
    default:
      return 'not-allowed';
  }
}
