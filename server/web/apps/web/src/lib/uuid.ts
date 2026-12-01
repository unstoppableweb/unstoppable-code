import { isUuid } from '@canopy/protocol/uuid';
export { isUuid } from '@canopy/protocol/uuid';

export function canonicalizeUuid(value: string): string {
  return value.toLowerCase();
}

export function isCanonicalUuid(value: string): boolean {
  return isUuid(value) && value === canonicalizeUuid(value);
}
