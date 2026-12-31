import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import {
  REMOTE_BRIDGE_CLIENT_INSTANCE_PREFIX,
  REMOTE_DEVICE_PRINCIPAL_PREFIX,
} from './desktop-ipc-caller';
import { LOCAL_DESKTOP_AUTHORITY_ID } from './desktop-runtime-identity';

export interface ArchiveRecoveryReviewerOptions {
  readonly portal?: boolean;
}

function hasNonEmptySuffix(value: string, prefix: string): boolean {
  return value.startsWith(prefix) && value.length > prefix.length;
}

export function isArchiveRecoveryReviewer(
  caller: CanopyCallerDescriptor,
  options: ArchiveRecoveryReviewerOptions = {},
): boolean {
  if (caller.authorityId !== LOCAL_DESKTOP_AUTHORITY_ID) return false;
  if (caller.principalId === 'local-desktop-user')
    return (
      caller.interfaceKind === 'desktop' ||
      (options.portal === true && caller.interfaceKind === 'portal')
    );
  return (
    caller.interfaceKind === 'desktop' &&
    hasNonEmptySuffix(caller.principalId, REMOTE_DEVICE_PRINCIPAL_PREFIX) &&
    hasNonEmptySuffix(
      caller.clientInstanceId,
      REMOTE_BRIDGE_CLIENT_INSTANCE_PREFIX,
    )
  );
}
