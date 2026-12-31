function isBlockedIpv4(hostname: string): boolean {
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(hostname)) return false;
  const octets = hostname.split('.').map(Number);
  const [a, b] = octets as [number, number, number, number];
  if (octets.some((octet) => octet > 255)) return true;
  if (a === 0) return true;
  if (a === 127) return true;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 169 && b === 254) return true;
  return false;
}

export function isSafeExternalImageUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:') return false;

  const hostname = url.hostname.replace(/\.$/, '');
  if (hostname.length === 0) return false;
  if (hostname.startsWith('[')) return false;
  if (hostname === 'localhost' || hostname.endsWith('.localhost')) {
    return false;
  }
  if (!hostname.includes('.')) return false;
  if (isBlockedIpv4(hostname)) return false;
  return true;
}
