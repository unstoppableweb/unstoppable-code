import { BlockList, isIP } from 'node:net';

const NON_PUBLIC_IPV4: readonly (readonly [string, number])[] = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
];

const NON_PUBLIC_IPV6: readonly (readonly [string, number])[] = [
  ['::', 128],
  ['::1', 128],
  ['64:ff9b:1::', 48],
  ['100::', 64],
  ['2001::', 23],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
  ['::', 96],
  ['::ffff:0:0:0', 96],
  ['2001:db8::', 32],
];

const NON_PUBLIC_NETWORKS = new BlockList();
for (const [address, prefix] of NON_PUBLIC_IPV4) {
  NON_PUBLIC_NETWORKS.addSubnet(address, prefix, 'ipv4');
  const [a, b, c, d] = address.split('.').map(Number);
  const high = ((a << 8) | b).toString(16);
  const low = ((c << 8) | d).toString(16);
  NON_PUBLIC_NETWORKS.addSubnet(`64:ff9b::${high}:${low}`, 96 + prefix, 'ipv6');
  NON_PUBLIC_NETWORKS.addSubnet(`2002:${high}:${low}::`, 16 + prefix, 'ipv6');
}
for (const [address, prefix] of NON_PUBLIC_IPV6) {
  NON_PUBLIC_NETWORKS.addSubnet(address, prefix, 'ipv6');
}

function mappedIpv4Address(address: string): string | null {
  const normalized = address.toLowerCase().replace(/^\[|\]$/g, '');
  const mappedPrefix = /^(?:::ffff:|0:0:0:0:0:ffff:)/;
  if (!mappedPrefix.test(normalized)) return null;
  const suffix = normalized.replace(mappedPrefix, '');
  if (isIP(suffix) === 4) return suffix;
  const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(suffix);
  if (!hexMatch) return null;
  const high = Number.parseInt(hexMatch[1], 16);
  const low = Number.parseInt(hexMatch[2], 16);
  return [high >> 8, high & 0xff, low >> 8, low & 0xff].join('.');
}

export function isNonPublicIpAddress(address: string): boolean {
  const normalized = address.toLowerCase().replace(/^\[|\]$/g, '');
  const mappedIpv4 = mappedIpv4Address(normalized);
  if (mappedIpv4) return NON_PUBLIC_NETWORKS.check(mappedIpv4, 'ipv4');
  const family = isIP(normalized);
  return (
    (family === 4 && NON_PUBLIC_NETWORKS.check(normalized, 'ipv4')) ||
    (family === 6 && NON_PUBLIC_NETWORKS.check(normalized, 'ipv6'))
  );
}
