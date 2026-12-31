import { isIP } from 'node:net';

export function normalizeEgressHost(host: string): string {
  let value = host.trim().toLowerCase();
  if (value.startsWith('[') && value.endsWith(']')) {
    value = value.slice(1, -1);
  }
  if (value.endsWith('.')) {
    value = value.slice(0, -1);
  }
  return value;
}

export function isLoopbackHost(host: string): boolean {
  const value = normalizeEgressHost(host);
  if (value === 'localhost') return true;
  if (isIP(value) === 4) return value.split('.')[0] === '127';
  if (isIP(value) !== 6) return false;
  if (value === '::1' || value === '0:0:0:0:0:0:0:1') return true;
  const mapped = /^(?:0{0,4}:){0,5}:?ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(
    value,
  )?.[1];
  if (mapped !== undefined) return isLoopbackHost(mapped);
  const hexMapped =
    /^(?:0{0,4}:){0,5}:?ffff:([0-9a-f]{1,4}):[0-9a-f]{1,4}$/.exec(value)?.[1];
  return hexMapped !== undefined && parseInt(hexMapped, 16) >> 8 === 0x7f;
}
