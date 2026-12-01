import { BlockList, isIP } from 'node:net';

// Source: https://api.fastly.com/public-ip-list
// Retrieved and validated 2026-10-12. Web backend maintainers refresh before releases
// and after Fastly range announcements; see docs/external-billing-api.md.
const FASTLY_RANGES = [
  '23.235.32.0/20',
  '43.249.72.0/22',
  '103.244.50.0/24',
  '103.245.222.0/23',
  '103.245.224.0/24',
  '104.156.80.0/20',
  '140.248.64.0/18',
  '140.248.128.0/17',
  '146.75.0.0/17',
  '151.101.0.0/16',
  '157.52.64.0/18',
  '167.82.0.0/17',
  '167.82.128.0/20',
  '167.82.160.0/20',
  '167.82.224.0/20',
  '172.111.64.0/18',
  '185.31.16.0/22',
  '199.27.72.0/21',
  '199.232.0.0/16',
  '2a04:4e40::/32',
  '2a04:4e42::/32',
] as const;
const ranges = new BlockList();
for (const cidr of FASTLY_RANGES) {
  const [address, prefix] = cidr.split('/');
  ranges.addSubnet(
    address,
    Number(prefix),
    isIP(address) === 4 ? 'ipv4' : 'ipv6',
  );
}

/** Input is a validated literal with IPv4-mapped IPv6 already unwrapped. */
export function isFastlyIp(address: string): boolean {
  const family = isIP(address);
  return family !== 0 && ranges.check(address, family === 4 ? 'ipv4' : 'ipv6');
}
