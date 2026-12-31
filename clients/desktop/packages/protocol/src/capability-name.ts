export function normalizeCapabilityName(name: string): string {
  const segments = name.split(':');
  const last = segments[segments.length - 1] ?? name;
  return last.toLowerCase().replace(/[^a-z0-9]/g, '');
}
