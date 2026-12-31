import { messageOwnerOf } from '@canopy/desktop-shared/lib/guest-account';
import {
  peekCanopyCloudAccount,
  peekCanopyCloudAccountIdentity,
  readCanopyCloudAccountWithStatus,
} from './canopy-cloud-account-store';

export function messageOwnerNow(): string | undefined {
  if (peekCanopyCloudAccountIdentity() === undefined) return undefined;
  const account = peekCanopyCloudAccount();
  return messageOwnerOf(account, account !== null);
}

export async function readMessageOwner(): Promise<string | undefined> {
  const read = await readCanopyCloudAccountWithStatus();
  return read.status === 'ok'
    ? messageOwnerOf(read.entry, read.entry !== null)
    : undefined;
}
