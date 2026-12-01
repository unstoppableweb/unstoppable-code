import { parseAuthorityQualifiedId } from '@canopy/protocol/authority-qualified-id';
import {
  mintPairedFenceToken,
  type PairedFenceToken,
} from './account-generation';

/**
 * The fence token for a person's action on `projectId`'s chat, minted at the
 * action itself: a Send press, a Stop or a notice's resend click
 * (CAN-8042). Undefined for a task of this computer or the cloud, which
 * needs none.
 */
export function mintFenceTokenFor(
  projectId: string,
): PairedFenceToken | undefined {
  const parsed = parseAuthorityQualifiedId(projectId);
  if (parsed?.authority.kind !== 'paired-computer') return undefined;
  return mintPairedFenceToken(parsed.authority.deviceId);
}
