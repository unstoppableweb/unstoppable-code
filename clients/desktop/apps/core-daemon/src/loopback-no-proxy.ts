export function appendLoopbackNoProxy(existing: string | undefined): string {
  const required = ['localhost', '127.0.0.1', '::1'];
  const entries = (existing ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  const lower = new Set(entries.map((item) => item.toLowerCase()));
  for (const host of required) {
    if (!lower.has(host)) {
      entries.push(host);
      lower.add(host);
    }
  }
  return entries.join(',');
}
