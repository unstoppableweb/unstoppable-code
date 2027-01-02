export function displayVersion(version: string | undefined): string | null {
  const trimmed = version?.trim().replace(/^v/i, '') ?? '';
  return trimmed === '' ? null : `v${trimmed}`;
}
