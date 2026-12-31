export const CLOUD_ID_PREFIX = 'cloud:';

export function isCloudLocalId(id: string): boolean {
  return id.startsWith(CLOUD_ID_PREFIX);
}
