import { parseAuthorityQualifiedId } from '@canopy/protocol/authority-qualified-id';
import {
  mintPairedFenceToken,
  type PairedFenceToken,
} from './account-generation';

export function mintFenceTokenFor(
  projectId: string,
): PairedFenceToken | undefined {
  const parsed = parseAuthorityQualifiedId(projectId);
  if (parsed?.authority.kind !== 'paired-computer') return undefined;
  return mintPairedFenceToken(parsed.authority.deviceId);
}
