import { BlockList, isIP } from 'node:net';
import type { DeviceKind } from '@canopy/protocol/device-relay';
import type { TunnelDestinationClass } from '@canopy/protocol/remote-control';

export function webPreviewControllerKind(kind: DeviceKind): boolean {
  return kind === 'desktop' || kind === 'mobile';
}

export type TunnelAddressKind =
  | 'loopback'
  | 'unspecified'
  | 'link-local'
  | 'multicast'
  | 'broadcast'
  | 'private'
  | 'ipv4-mapped'
  | 'reserved'
  | 'public';

export interface TunnelAddress {
  address: string;
  family: 4 | 6;
}

export type TunnelPolicyRefusal = 'lan-class' | 'not-loopback' | 'other-name';

export type TunnelDestinationPlan =
  | { kind: 'dial'; candidates: readonly TunnelAddress[] }
  | { kind: 'resolve-localhost' }
  | { kind: 'refuse'; reason: TunnelPolicyRefusal };

const IPV4_LOOPBACK: TunnelAddress = { address: '127.0.0.1', family: 4 };
const IPV6_LOOPBACK: TunnelAddress = { address: '::1', family: 6 };

function subnets(
  entries: ReadonlyArray<readonly [string, number, 'ipv4' | 'ipv6']>,
): BlockList {
  const list = new BlockList();
  for (const [network, prefix, type] of entries)
    list.addSubnet(network, prefix, type);
  return list;
}

const IPV4_KINDS: ReadonlyArray<readonly [TunnelAddressKind, BlockList]> = [
  ['loopback', subnets([['127.0.0.0', 8, 'ipv4']])],
  ['unspecified', subnets([['0.0.0.0', 8, 'ipv4']])],
  ['link-local', subnets([['169.254.0.0', 16, 'ipv4']])],
  ['multicast', subnets([['224.0.0.0', 4, 'ipv4']])],
  ['broadcast', subnets([['255.255.255.255', 32, 'ipv4']])],
  [
    'private',
    subnets([
      ['10.0.0.0', 8, 'ipv4'],
      ['172.16.0.0', 12, 'ipv4'],
      ['192.168.0.0', 16, 'ipv4'],
      ['100.64.0.0', 10, 'ipv4'],
    ]),
  ],
  [
    'reserved',
    subnets([
      ['192.0.0.0', 24, 'ipv4'],
      ['198.18.0.0', 15, 'ipv4'],
      ['240.0.0.0', 4, 'ipv4'],
    ]),
  ],
];

const IPV6_KINDS: ReadonlyArray<readonly [TunnelAddressKind, BlockList]> = [
  ['ipv4-mapped', subnets([['::ffff:0:0', 96, 'ipv6']])],
  ['loopback', subnets([['::1', 128, 'ipv6']])],
  ['unspecified', subnets([['::', 128, 'ipv6']])],
  [
    'link-local',
    subnets([
      ['fe80::', 10, 'ipv6'],
      ['fd00:ec2::254', 128, 'ipv6'],
    ]),
  ],
  ['multicast', subnets([['ff00::', 8, 'ipv6']])],
  [
    'private',
    subnets([
      ['fc00::', 7, 'ipv6'],
      ['fec0::', 10, 'ipv6'],
    ]),
  ],
  [
    'reserved',
    subnets([
      ['::', 96, 'ipv6'],
      ['64:ff9b::', 96, 'ipv6'],
      ['2001:db8::', 32, 'ipv6'],
      ['100::', 64, 'ipv6'],
    ]),
  ],
];

export function parseAddressLiteral(host: string): TunnelAddress | null {
  const bare =
    host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  const family = isIP(bare);
  if (family === 4 || family === 6) return { address: bare, family };
  return null;
}

export function classifyAddress(address: TunnelAddress): TunnelAddressKind {
  if (address.family === 6 && address.address.includes('%'))
    return 'link-local';
  const type = address.family === 4 ? 'ipv4' : 'ipv6';
  const kinds = address.family === 4 ? IPV4_KINDS : IPV6_KINDS;
  for (const [kind, list] of kinds) {
    if (list.check(address.address, type)) return kind;
  }
  return 'public';
}

export function isLoopbackName(host: string): boolean {
  const name = host.toLowerCase().replace(/\.+$/, '');
  return name === 'localhost' || name.endsWith('.localhost');
}

export function planDestination(request: {
  host: string;
  class: TunnelDestinationClass;
}): TunnelDestinationPlan {
  if (request.class !== 'loopback')
    return { kind: 'refuse', reason: 'lan-class' };
  const literal = parseAddressLiteral(request.host);
  if (literal) {
    return classifyAddress(literal) === 'loopback'
      ? { kind: 'dial', candidates: [literal] }
      : { kind: 'refuse', reason: 'not-loopback' };
  }
  if (!isLoopbackName(request.host))
    return { kind: 'refuse', reason: 'other-name' };
  if (request.host.toLowerCase().replace(/\.+$/, '') === 'localhost')
    return { kind: 'resolve-localhost' };
  return { kind: 'dial', candidates: [IPV4_LOOPBACK, IPV6_LOOPBACK] };
}

export function loopbackCandidates(
  resolved: readonly TunnelAddress[],
): TunnelAddress[] {
  const candidates: TunnelAddress[] = [];
  const seen = new Set<string>();
  const add = (address: TunnelAddress): void => {
    const key = `${String(address.family)}/${address.address}`;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push(address);
  };
  for (const address of resolved)
    if (classifyAddress(address) === 'loopback') add(address);
  const families = new Set(candidates.map((address) => address.family));
  if (!families.has(4)) add(IPV4_LOOPBACK);
  if (!families.has(6)) add(IPV6_LOOPBACK);
  return candidates;
}
